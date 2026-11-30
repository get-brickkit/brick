import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import {
  LOCAL_FILES_ROUTE,
  StorageError,
  brick,
  defineSecret,
  defineService,
  defineStorage,
  resetSecrets,
  s3,
  useDeps,
  type FileStorage,
} from "../src";
import { localFilesRoute, signFileLink } from "../src/file-storage";
import { get, track } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "brick-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const localFiles = () =>
  defineStorage({
    driver: s3({ prefix: "files/", local: join(root, `store-${++dirs}`) }),
  });

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failure = (effect: Effect.Effect<unknown, StorageError>) =>
  Effect.runPromise(Effect.flip(effect)).then((error) => error.message);

/** A CRM whose actions keep the caller's files, in the files dep, under the organisation in the `x-org` header. */
function crm(files: FileStorage) {
  const service = defineService("crm", {
    deps: { files },
    identity: ({ request }) =>
      Effect.succeed({
        id: "user",
        tenant: request.headers.get("x-org") ?? "acme",
      }),
  });
  service.action({
    name: "attach",
    input: Schema.Struct({ text: Schema.String }),
    output: Schema.Struct({ id: Schema.String, contentType: Schema.String }),
    execute: ({ input, ctx }) =>
      Effect.map(
        ctx.deps.files.put(new Blob([input.text]), {
          contentType: "application/pdf",
        }),
        ({ id, contentType }) => ({ id, contentType }),
      ),
  });
  service.action({
    name: "link",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ url: Schema.String }),
    execute: ({ input, ctx }) =>
      Effect.map(
        ctx.deps.files.url(input.id, { download: "report é.pdf" }),
        (url) => ({ url }),
      ),
  });
  service.action({
    name: "read",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ text: Schema.NullOr(Schema.String) }),
    execute: ({ input, ctx }) =>
      Effect.gen(function* () {
        const file = yield* ctx.deps.files.get(input.id);
        return { text: file ? yield* Effect.promise(() => file.text()) : null };
      }),
  });
  service.action({
    name: "remove",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input, ctx }) => ctx.deps.files.delete(input.id),
  });
  return service;
}

const serve = (files: FileStorage) =>
  track(brick({ services: [crm(files)], requestLogging: false, docs: false }));
const json = (
  app: { handle(r: Request): Promise<Response> },
  path: string,
  body: unknown,
  org = "acme",
) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-org": org },
      body: JSON.stringify(body),
    }),
  );
const open = (app: { handle(r: Request): Promise<Response> }, link: string) =>
  app.handle(new Request(`http://localhost${link}`));

describe("file storage", () => {
  it("puts, links, reads and deletes a file over HTTP, in local mode", async () => {
    const app = serve(localFiles());
    const put = await json(app, "/api/crm/attach", { text: "hello" });
    expect(put.status).toBe(200);
    const { id, contentType } = (await put.json()) as {
      id: string;
      contentType: string;
    };
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(contentType).toBe("application/pdf");
    const text = async (response: Response) =>
      ((await response.json()) as any).text;
    expect(await text(await json(app, "/api/crm/read", { id }))).toBe("hello");

    const link = (
      (await (await json(app, "/api/crm/link", { id })).json()) as any
    ).url as string;
    expect(link.startsWith(`${LOCAL_FILES_ROUTE}?token=`)).toBe(true);
    const served = await open(app, link);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("hello");
    expect(served.headers.get("content-type")).toBe("application/pdf");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-disposition")).toBe(
      `attachment; filename="report _.pdf"; filename*=UTF-8''report%20%C3%A9.pdf`,
    );

    await json(app, "/api/crm/remove", { id });
    expect(await text(await json(app, "/api/crm/read", { id }))).toBeNull();
    expect((await open(app, link)).status).toBe(404);
  });

  it("keeps the key under the prefix and a digest of the tenant, on disk", async () => {
    const files = localFiles();
    const { id } = await run(files.in("org/1").put(new Blob(["x"])));
    const dir = join(root, `store-${dirs}`);
    expect(existsSync(join(dir, "files", digest("org/1"), id))).toBe(true);
  });

  it("keeps tenants apart on disk when they differ only by case, end in a dot, or are long", async () => {
    const files = localFiles();
    const { id } = await run(files.in("Acme").put(new Blob(["upper"])));
    const lower = files.in("acme");
    expect(await run(lower.get(id))).toBeUndefined();
    await run(lower.delete(id));
    expect(await (await run(files.in("Acme").get(id)))?.text()).toBe("upper");

    const dotted = await run(files.in("globex.").put(new Blob(["dot"])));
    expect(await run(files.in("globex").get(dotted.id))).toBeUndefined();
    expect(await (await run(files.in("globex.").get(dotted.id)))?.text()).toBe(
      "dot",
    );

    const long = "t".repeat(300);
    const stored = await run(files.in(long).put(new Blob(["long"])));
    expect(await (await run(files.in(long).get(stored.id)))?.text()).toBe(
      "long",
    );

    for (const tenant of ["\ud800", "a\ud801", "", ".", ".."])
      expect(() => files.in(tenant)).toThrow("tenant must be");
  });

  it("returns the content type it stored, normalised", async () => {
    const acme = localFiles().in("acme");
    const stored = await run(
      acme.put(new Blob(["x"]), { contentType: "Image/PNG" }),
    );
    expect(stored.contentType).toBe("image/png");
    expect((await run(acme.get(stored.id)))?.type).toBe(stored.contentType);
  });

  it("refuses a link valid for more than 7 days", async () => {
    const acme = localFiles().in("acme");
    const { id } = await run(acme.put(new Blob(["x"])));
    expect(
      await failure(acme.url(id, { expiresInMs: 7 * 24 * 3600_000 + 1 })),
    ).toContain("at most 7 days");
    expect(await failure(acme.url(id, { expiresInMs: 2 ** 53 - 1 }))).toContain(
      "at most 7 days",
    );
    expect(await failure(acme.url(id, { expiresInMs: 0 }))).toContain(
      "positive integer",
    );
    expect(
      await run(acme.url(id, { expiresInMs: 7 * 24 * 3600_000 })),
    ).toContain(LOCAL_FILES_ROUTE);
  });

  it("never reaches another tenant's file", async () => {
    const files = localFiles();
    const app = serve(files);
    const { id } = await run(files.in("acme").put(new Blob(["secret"])));
    const read = await json(app, "/api/crm/read", { id }, "globex");
    expect(await read.json()).toEqual({ text: null });
    const link = (
      (await (await json(app, "/api/crm/link", { id }, "globex")).json()) as any
    ).url;
    expect((await open(app, link)).status).toBe(404);
    await json(app, "/api/crm/remove", { id }, "globex");
    expect(await (await run(files.in("acme").get(id)))?.text()).toBe("secret");
    expect(await run(files.in("globex").get(id))).toBeUndefined();
  });

  it("refuses ids that are not UUIDs, or resolves them to nothing", async () => {
    const files = localFiles();
    const acme = files.in("acme");
    const { id } = await run(acme.put(new Blob(["x"])));
    const globex = files.in("globex");
    for (const bad of [
      "../x",
      `../acme/${id}`,
      `..%2Facme%2F${id}`,
      `acme/${id}`,
      `https://bucket.s3.amazonaws.com/files/acme/${id}`,
      "",
      id.toUpperCase().replace(/./, "/"),
    ]) {
      expect(await run(globex.get(bad))).toBeUndefined();
      await run(globex.delete(bad));
      expect(await failure(globex.url(bad))).toContain("is not a file id");
    }
    expect(await run(acme.get(id))).toBeDefined();
  });

  it("fails put without a Blob", async () => {
    expect(
      await failure(
        localFiles()
          .in("acme")
          .put("text" as never),
      ),
    ).toContain("needs a Blob");
  });
});

describe("file storage in a service's deps", () => {
  /** A service whose callers' tenant is the `x-org` header, when they send one. */
  const tenants = () =>
    defineService("tenants", {
      deps: { files: localFiles() },
      identity: ({ request }) => {
        const tenant = request.headers.get("x-org");
        return Effect.succeed({ id: "user", ...(tenant && { tenant }) });
      },
    });
  const from = (org?: string) => ({
    request: new Request("http://localhost", {
      headers: org ? { "x-org": org } : {},
    }),
  });

  it("scopes ctx.deps to the caller's tenant, and leaves `in` to code outside a call", async () => {
    const service = tenants();
    const seen = service.action({
      name: "seen",
      output: Schema.Struct({ kind: Schema.String, hasIn: Schema.Boolean }),
      execute: ({ ctx }) =>
        Effect.succeed({
          kind: ctx.deps.files.kind,
          hasIn: "in" in ctx.deps.files,
        }),
    });
    expect(await run(seen.run(undefined, from("acme")))).toEqual({
      kind: "file",
      hasIn: false,
    });
    const { id } = await run(
      useDeps(service)
        .files.in("acme")
        .put(new Blob(["x"])),
    );
    const read = service.action({
      name: "read",
      input: Schema.Struct({ id: Schema.String }),
      output: Schema.NullOr(Schema.String),
      execute: ({ input, ctx }) =>
        Effect.flatMap(ctx.deps.files.get(input.id), (file) =>
          file ? Effect.promise(() => file.text()) : Effect.succeed(null),
        ),
    });
    expect(await run(read.run({ id }, from("acme")))).toBe("x");
    expect(await run(read.run({ id }, from("globex")))).toBeNull();
  });

  it("fails a file call that has no tenant", async () => {
    const service = tenants();
    const put = service.action({
      name: "put",
      output: Schema.String,
      execute: ({ ctx }) =>
        ctx.deps.files.put(new Blob(["x"])).pipe(
          Effect.match({
            onFailure: (error) => error.message,
            onSuccess: () => "stored",
          }),
        ),
    });
    expect(await run(put.run(undefined, from()))).toContain(
      "this call has no tenant",
    );
  });

  it("fails a file call whose tenant is not usable with a StorageError, not a defect", async () => {
    const service = tenants();
    const put = service.action({
      name: "put",
      output: Schema.String,
      execute: ({ ctx }) =>
        ctx.deps.files.put(new Blob(["x"])).pipe(
          Effect.match({
            onFailure: (error) => `${error._tag}: ${error.message}`,
            onSuccess: () => "stored",
          }),
        ),
    });
    for (const org of [".", ".."])
      expect(await run(put.run(undefined, from(org)))).toContain(
        "StorageError: File storage: the tenant must be",
      );
  });

  it("refuses an app whose service has file storage but no identity", () => {
    const service = defineService("anonymous", {
      deps: { files: localFiles() },
    });
    expect(() => brick({ services: [service] })).toThrow(
      'Service "anonymous" has file storage "files" in its deps or a plugin\'s but no identity',
    );
  });

  it("serves /_brick/files only for the storages of its own services", async () => {
    const mine = track(
      brick({ services: [crm(localFiles())], requestLogging: false }),
    );
    const theirs = track(
      brick({ services: [defineService("plain")], requestLogging: false }),
    );
    const { id } = (await (
      await json(mine, "/api/crm/attach", { text: "mine" })
    ).json()) as { id: string };
    const link = (
      (await (await json(mine, "/api/crm/link", { id })).json()) as any
    ).url as string;
    expect((await open(mine, link)).status).toBe(200);
    // An app with no file storage of its own has no such route, and one with another storage does not know this one's folder.
    expect((await open(theirs, link)).status).toBe(404);
    const other = track(
      brick({ services: [crm(localFiles())], requestLogging: false }),
    );
    expect((await open(other, link)).status).toBe(403);
  });
});

describe("the local files route", () => {
  function app() {
    const files = localFiles();
    const dir = join(root, `store-${dirs}`);
    return { files, dir, app: serve(files) };
  }
  // Always differs from `mac`: the real one may already end in "AA".
  const tampered = (mac: string) =>
    `${mac.slice(0, -2)}${mac.endsWith("AA") ? "BA" : "AA"}`;
  const tokenOf = (link: string) =>
    new URL(link, "http://localhost").searchParams.get("token")!;

  it("refuses an expired, tampered or foreign token", async () => {
    const { files, dir, app: served } = app();
    const acme = files.in("acme");
    const { id } = await run(acme.put(new Blob(["x"])));
    const key = `files/${digest("acme")}/${id}`;
    const d = digest(dir);
    const route = (token: string) =>
      open(served, `${LOCAL_FILES_ROUTE}?token=${token}`);
    const signed = (expiresAt: number) =>
      signFileLink({
        dirDigest: d,
        key,
        expiresAt,
        disposition: "attachment",
      });
    expect((await route(signed(Date.now() + 60_000))).status).toBe(200);
    expect((await route(signed(Date.now() - 1))).status).toBe(403);

    const token = tokenOf(await run(acme.url(id)));
    const [payload, mac] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    expect(JSON.stringify(claims)).not.toContain(root);
    expect(claims.dirDigest).toBe(d);
    const forged = Buffer.from(
      JSON.stringify({ ...claims, key: "files/globex/x" }),
    ).toString("base64url");
    expect((await route(`${forged}.${mac}`)).status).toBe(403);
    expect((await route(`${payload}.${tampered(mac!)}`)).status).toBe(403);
    expect((await route("")).status).toBe(403);
    for (const other of [root, dir, digest(root)])
      expect(
        (await route(signFileLink({ ...claims, dirDigest: other }))).status,
      ).toBe(403);
  });

  it("refuses a tampered MAC even when the real one already ends in the tamper's characters", async () => {
    const { files, dir, app: served } = app();
    const { id } = await run(files.in("acme").put(new Blob(["x"])));
    const mine = {
      dirDigest: digest(dir),
      key: `files/${digest("acme")}/${id}`,
      disposition: "attachment" as const,
    };
    let expiresAt = Date.now() + 60_000;
    while (!signFileLink({ ...mine, expiresAt }).endsWith("AA")) expiresAt++;
    const [payload, mac] = signFileLink({ ...mine, expiresAt }).split(".");
    const response = await open(
      served,
      `${LOCAL_FILES_ROUTE}?token=${payload}.${tampered(mac!)}`,
    );
    expect(response.status).toBe(403);
  });

  it("answers a signed link for a directory it was told of, and 404 for a file that is not there", async () => {
    const token = signFileLink({
      dirDigest: digest("/some/dir"),
      key: "files/x",
      expiresAt: Date.now() + 60_000,
      disposition: "attachment",
    });
    const response = await localFilesRoute(new Set(["/some/dir"]))(
      new Request(`http://localhost${LOCAL_FILES_ROUTE}?token=${token}`),
    );
    expect(response.status).toBe(404);
  });

  it("serves nothing outside the directory: no `..`, no symlink", async () => {
    const { dir, app: served } = app();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "backup");
    writeFileSync(`${outside}.type`, "text/plain");
    await run(
      defineStorage({ driver: s3({ local: dir }) })
        .in("acme")
        .put(new Blob(["x"])),
    );
    symlinkSync(outside, join(dir, digest("acme"), "link"));
    writeFileSync(join(dir, digest("acme"), "link.type"), "text/plain");
    for (const key of [
      "../outside.txt",
      "acme/../../outside.txt",
      `${digest("acme")}/link`,
    ]) {
      const token = signFileLink({
        dirDigest: digest(dir),
        key,
        expiresAt: Date.now() + 60_000,
        disposition: "attachment",
      });
      const response = await open(
        served,
        `${LOCAL_FILES_ROUTE}?token=${token}`,
      );
      expect(response.status).toBe(404);
    }
  });

  it("follows no symlinked folder: put refuses, delete and get see nothing, a linked .type is not served", async () => {
    const { files, dir, app: served } = app();
    const prefix = join(dir, "files");
    mkdirSync(prefix, { recursive: true });
    const elsewhere = join(root, `elsewhere-${dirs}`);
    mkdirSync(elsewhere);
    const id = crypto.randomUUID();
    writeFileSync(join(elsewhere, id), "outside");
    writeFileSync(join(elsewhere, `${id}.type`), "text/plain");
    symlinkSync(elsewhere, join(prefix, digest("mallory")));
    const mallory = files.in("mallory");
    expect(await failure(mallory.put(new Blob(["x"])))).toContain(
      "not inside the local directory",
    );
    expect(await run(mallory.get(id))).toBeUndefined();
    await run(mallory.delete(id));
    expect(readFileSync(join(elsewhere, id), "utf8")).toBe("outside");

    const { id: secret } = await run(files.in("acme").put(new Blob(["acme"])));
    symlinkSync(join(prefix, digest("acme")), join(prefix, digest("evil")));
    const evil = files.in("evil");
    expect(await run(evil.get(secret))).toBeUndefined();
    expect((await open(served, await run(evil.url(secret)))).status).toBe(404);
    await run(evil.delete(secret));
    expect(await (await run(files.in("acme").get(secret)))?.text()).toBe(
      "acme",
    );

    const acme = files.in("acme");
    const { id: typed } = await run(acme.put(new Blob(["x"])));
    const side = join(prefix, digest("acme"), `${typed}.type`);
    rmSync(side);
    symlinkSync(join(elsewhere, `${id}.type`), side);
    expect(await run(acme.get(typed))).toBeUndefined();
    expect((await open(served, await run(acme.url(typed)))).status).toBe(404);
  });

  it("is mounted once a file storage in local mode exists", async () => {
    const { app: served } = app();
    expect((await get(served, LOCAL_FILES_ROUTE)).status).toBe(403);
  });

  it("warns once for each directory when local mode runs in production", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const warnings = () =>
      warn.mock.calls.filter(([line]) =>
        String(line).includes("NODE_ENV is production"),
      ).length;
    try {
      const { dir } = app();
      const once = warnings();
      expect(once).toBeGreaterThan(0);
      expect(warn.mock.calls.some(([line]) => String(line).includes(dir))).toBe(
        true,
      );
      app();
      await get(app().app, "/_brick/files");
      expect(warnings()).toBe(once + 2);
    } finally {
      process.env.NODE_ENV = env;
      warn.mockRestore();
    }
  });
});

function fakeS3(status?: number) {
  const objects = new Map<string, { body: ArrayBuffer; type: string }>();
  const requests: { method: string; path: string }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const path = decodeURIComponent(new URL(request.url).pathname);
      requests.push({ method: request.method, path });
      if (status) return new Response("<Error/>", { status });
      if (request.method === "PUT") {
        objects.set(path, {
          body: await request.arrayBuffer(),
          type: request.headers.get("content-type") ?? "",
        });
        return new Response(null, { status: 200 });
      }
      if (request.method === "DELETE") {
        objects.delete(path);
        return new Response(null, { status: 204 });
      }
      const object = objects.get(path);
      return object
        ? new Response(object.body, {
            headers: { "content-type": object.type },
          })
        : new Response("<Error><Code>NoSuchKey</Code></Error>", {
            status: 404,
          });
    },
  });
  return { server, requests, endpoint: `http://localhost:${server.port}` };
}

describe("the s3 driver, against a local stand-in", () => {
  it("connects and reads credentials only on the first call", async () => {
    const fake = fakeS3();
    try {
      let reads = 0;
      resetSecrets();
      const secret = defineSecret("BRICK_TEST_S3_SECRET", {
        default: "SK",
      }).validate(() => {
        reads++;
      });
      const files = defineStorage({
        driver: s3({
          bucket: "b",
          endpoint: fake.endpoint,
          accessKeyId: "AK",
          secretAccessKey: secret,
        }),
      });
      expect(fake.requests).toHaveLength(0);
      expect(reads).toBe(0);
      expect(
        await run(files.in("acme").get(crypto.randomUUID())),
      ).toBeUndefined();
      expect(reads).toBe(1);
      expect(fake.requests).toHaveLength(1);
    } finally {
      resetSecrets();
      fake.server.stop(true);
    }
  });

  it("puts under the prefix and tenant, reads, deletes, and presigns a download", async () => {
    const fake = fakeS3();
    try {
      const files = defineStorage({
        driver: s3({
          bucket: "crm-uploads",
          prefix: "files/",
          endpoint: fake.endpoint,
          region: "us-east-1",
          accessKeyId: "AK",
          secretAccessKey: "SK",
        }),
      });
      const acme = files.in("acme corp");
      const stored = await run(
        acme.put(new File(["%PDF"], "a.pdf", { type: "application/pdf" })),
      );
      const key = `/crm-uploads/files/acme%20corp/${stored.id}`;
      expect(fake.requests).toEqual([{ method: "PUT", path: key }]);
      const blob = await run(acme.get(stored.id));
      expect(await blob?.text()).toBe("%PDF");
      expect(blob?.type).toBe("application/pdf");
      expect(await run(files.in("globex").get(stored.id))).toBeUndefined();

      const url = new URL(
        await run(acme.url(stored.id, { download: "Q3.pdf" })),
      );
      expect(url.origin).toBe(fake.endpoint);
      expect(decodeURIComponent(url.pathname)).toBe(key);
      expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
      expect(url.searchParams.get("X-Amz-Credential")?.startsWith("AK/")).toBe(
        true,
      );
      expect(url.searchParams.get("response-content-disposition")).toBe(
        `attachment; filename="Q3.pdf"; filename*=UTF-8''Q3.pdf`,
      );

      await run(acme.delete(stored.id));
      expect(fake.requests.at(-1)).toEqual({ method: "DELETE", path: key });
      expect(await run(acme.get(stored.id))).toBeUndefined();
    } finally {
      fake.server.stop(true);
    }
  });

  it("fails on a 403 reading a file, instead of answering undefined", async () => {
    const fake = fakeS3(403);
    try {
      const files = defineStorage({
        driver: s3({
          bucket: "b",
          endpoint: fake.endpoint,
          accessKeyId: "AK",
          secretAccessKey: "SK",
        }),
      });
      expect(
        await failure(files.in("acme").get(crypto.randomUUID())),
      ).toContain("S3 answered 403");
    } finally {
      fake.server.stop(true);
    }
  });

  it("keeps a signed URL out of the error when S3 cannot be reached", async () => {
    const fake = fakeS3();
    fake.server.stop(true);
    const acme = defineStorage({
      driver: s3({
        bucket: "b",
        endpoint: fake.endpoint,
        accessKeyId: "AK",
        secretAccessKey: "SK",
      }),
    }).in("acme");
    for (const [operation, call] of [
      ["reading", () => acme.get(crypto.randomUUID())],
      ["writing", () => acme.put(new Blob(["x"]))],
      ["deleting", () => acme.delete(crypto.randomUUID())],
    ] as const) {
      const message = await failure(call());
      expect(message).toContain(`S3 failed ${operation} a file`);
      for (const leak of ["X-Amz-Signature", "localhost", "acme"])
        expect(message).not.toContain(leak);
    }
  });

  it("refuses to run without a bucket, until one is set in the environment", async () => {
    const env = {
      S3_BUCKET: process.env.S3_BUCKET,
      AWS_BUCKET: process.env.AWS_BUCKET,
    };
    delete process.env.S3_BUCKET;
    delete process.env.AWS_BUCKET;
    try {
      const options = {
        prefix: "files/",
        endpoint: "http://localhost:1",
        accessKeyId: "AK",
        secretAccessKey: "SK",
      };
      const files = defineStorage({ driver: s3(options) });
      expect(
        await failure(files.in("crm-backups").get(crypto.randomUUID())),
      ).toContain("s3(): no bucket");
      expect(
        await failure(files.in("acme").url(crypto.randomUUID())),
      ).toContain("s3(): no bucket");
      process.env.S3_BUCKET = "from-env";
      const fromEnv = defineStorage({ driver: s3(options) });
      expect(
        new URL(await run(fromEnv.in("acme").url(crypto.randomUUID())))
          .pathname,
      ).toStartWith("/from-env/files/acme/");
    } finally {
      for (const [name, value] of Object.entries(env))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });

  it("refuses a link valid for more than 7 days", async () => {
    const files = defineStorage({
      driver: s3({
        bucket: "b",
        endpoint: "http://localhost:1",
        accessKeyId: "AK",
        secretAccessKey: "SK",
      }),
    });
    expect(
      await failure(
        files
          .in("acme")
          .url(crypto.randomUUID(), { expiresInMs: 30 * 24 * 3600_000 }),
      ),
    ).toContain("at most 7 days");
  });

  it("refuses a prefix that leaves the bucket's folder", () => {
    for (const prefix of ["/files/", "../", "a/./b/", "a/../"])
      expect(() => s3({ prefix })).toThrow("prefix must not");
  });
});
