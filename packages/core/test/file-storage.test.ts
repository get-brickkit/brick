import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Fiber,
  Layer,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import * as Brick from "../src";
import {
  S3_PART_SIZE,
  localFilesRoute,
  signFileLink,
} from "../src/file-storage";
import { TestApp } from "../src/testing";
import { get, track } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "brick-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const localFiles = () =>
  Brick.Storage({
    driver: Brick.s3({
      prefix: "files/",
      local: join(root, `store-${++dirs}`),
    }),
  });

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failure = (effect: Effect.Effect<unknown, { message: string }>) =>
  Effect.runPromise(Effect.flip(effect)).then((error) => error.message);

class Files extends Context.Service<Files, Brick.FileStorage>()(
  "test/file-storage/Files",
) {}

class Member extends Context.Service<Member, { org: string }>()(
  "test/file-storage/Member",
) {}
/** The caller, in the organisation of the `x-org` header; their identity carries it as the tenant. */
const Signed = Brick.Middleware({
  provides: Member,
  resolve: ({ request }) =>
    Effect.succeed({ org: request.headers.get("x-org") ?? "acme" }),
  identity: ({ org }) => ({ id: "user", tenant: org }),
});

/** A CRM whose actions keep files, from the Files service, under the tenant of the middleware's identity. */
function crm(name = "crm") {
  const service = Brick.Service(name, { middleware: [Signed] });
  const mine = <A, E>(
    use: (files: ReturnType<Brick.FileStorage["in"]>) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const storage = yield* Files;
      const identity = (yield* Brick.CurrentIdentity)!;
      return yield* use(storage.in(identity.tenant!));
    }).pipe(Effect.orDie);
  service.action({
    name: "attach",
    input: Schema.Struct({ text: Schema.String }),
    output: Schema.Struct({ id: Schema.String, contentType: Schema.String }),
    execute: ({ input }) =>
      mine((files) =>
        Effect.map(
          files.put(new Blob([input.text]), { contentType: "application/pdf" }),
          ({ id, contentType }) => ({ id, contentType }),
        ),
      ),
  });
  service.action({
    name: "link",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ url: Schema.String }),
    // Not `mine`: a NotFound must reach the client.
    execute: ({ input }) =>
      Effect.gen(function* () {
        const storage = yield* Files;
        const identity = (yield* Brick.CurrentIdentity)!;
        const url = yield* storage
          .in(identity.tenant!)
          .url(input.id, { download: "report é.pdf" })
          .pipe(Effect.catchTag("StorageError", Effect.die));
        return { url };
      }),
  });
  service.action({
    name: "read",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ text: Schema.NullOr(Schema.String) }),
    execute: ({ input }) =>
      mine((files) =>
        Effect.gen(function* () {
          const file = yield* files.get(input.id);
          return {
            text: file ? yield* Effect.promise(() => file.text()) : null,
          };
        }),
      ),
  });
  service.action({
    name: "remove",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => mine((files) => files.delete(input.id)),
  });
  return service;
}

/** The CRM over `files`, which the app serves signed links for. */
const serve = (files: Brick.FileStorage, served = true) =>
  track(
    Brick.App({
      services: [crm()],
      layer: Layer.succeed(Files, files),
      ...(served && { files: [files] }),
      requestLogging: false,
      docs: false,
    }),
  );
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
  app.handle(new Request(new URL(link, "http://localhost")));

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
    expect(link).toStartWith(`${Brick.LOCAL_FILES_ROUTE}?token=`);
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
    ).toContain(Brick.LOCAL_FILES_ROUTE);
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

  it("tenants a file action by the middleware's identity: each caller's files are theirs alone", async () => {
    const files = localFiles();
    const app = serve(files);
    const put = async (text: string, org: string) =>
      (
        (await (
          await json(app, "/api/crm/attach", { text }, org)
        ).json()) as any
      ).id as string;
    const read = async (id: string, org: string) =>
      ((await (await json(app, "/api/crm/read", { id }, org)).json()) as any)
        .text;
    const acmeId = await put("acme's", "acme");
    const globexId = await put("globex's", "globex");
    expect(await read(acmeId, "acme")).toBe("acme's");
    expect(await read(globexId, "globex")).toBe("globex's");
    // Neither reads the other's file, though they know its id.
    expect(await read(acmeId, "globex")).toBeNull();
    expect(await read(globexId, "acme")).toBeNull();
    // The files sit under the tenants the identity named.
    expect(await (await run(files.in("acme").get(acmeId)))?.text()).toBe(
      "acme's",
    );
    expect(await run(files.in("acme").get(globexId))).toBeUndefined();
    expect(await (await run(files.in("globex").get(globexId)))?.text()).toBe(
      "globex's",
    );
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
      const refused = await Effect.runPromise(Effect.flip(globex.url(bad)));
      expect(refused._tag).toBe("NotFound");
    }
    expect(await run(acme.get(id))).toBeDefined();
  });

  it("answers 404 when url() gets an id that is not a UUID", async () => {
    const app = serve(localFiles());
    const response = await json(app, "/api/crm/link", { id: "not-a-uuid" });
    expect(response.status).toBe(404);
    expect(((await response.json()) as any).code).toBe("NOT_FOUND");
  });

  it("makes a local link absolute only on publicUrl, never on the request's Host or X-Forwarded-*", async () => {
    const linkFor = async (
      files: Brick.FileStorage,
      url: string,
      headers: Record<string, string> = {},
    ) => {
      const { id } = await run(files.in("acme").put(new Blob(["x"])));
      const response = await serve(files).handle(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ id }),
        }),
      );
      return ((await response.json()) as any).url as string;
    };
    const path = `${Brick.LOCAL_FILES_ROUTE}?token=`;
    expect(
      await linkFor(localFiles(), "http://evil.test/api/crm/link"),
    ).toStartWith(path);
    expect(
      await linkFor(localFiles(), "http://localhost/api/crm/link", {
        "x-forwarded-host": "evil.test",
        "x-forwarded-proto": "javascript",
      }),
    ).toStartWith(path);
    const configured = Brick.Storage({
      driver: Brick.s3({
        prefix: "files/",
        local: join(root, `store-${++dirs}`),
        publicUrl: "https://files.example.com/ignored/path",
      }),
    });
    expect(
      await linkFor(configured, "http://evil.test/api/crm/link", {
        "x-forwarded-host": "evil.test",
      }),
    ).toStartWith(`https://files.example.com${path}`);
    for (const publicUrl of ["javascript:alert(1)", "files.example.com", ""])
      expect(() => Brick.s3({ local: root, publicUrl })).toThrow(
        "publicUrl must be an http or https URL",
      );
  });

  it("keeps local links working after a restart", async () => {
    const dir = join(root, `store-${++dirs}`);
    const script = `
      import * as Brick from ${JSON.stringify(join(import.meta.dir, "../src"))};
      import { Effect } from "effect";
      const files = Brick.Storage({ driver: Brick.s3({ prefix: "files/", local: ${JSON.stringify(dir)} }) });
      const acme = files.in("acme");
      await Effect.runPromise(acme.put(new Blob(["before"])).pipe(Effect.flatMap(({ id }) => acme.url(id)), Effect.map(console.log)));
    `;
    const before = Bun.spawnSync(["bun", "-e", script], {
      cwd: import.meta.dir,
    });
    expect(before.exitCode).toBe(0);
    const link = before.stdout.toString().trim();
    const files = Brick.Storage({
      driver: Brick.s3({ prefix: "files/", local: dir }),
    });
    const served = await open(serve(files), link);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("before");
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

describe("file storage served by the app", () => {
  it("serves /_brick/files only for the storages given in Brick.App({ files })", async () => {
    const mine = serve(localFiles());
    const { id } = (await (
      await json(mine, "/api/crm/attach", { text: "mine" })
    ).json()) as { id: string };
    const link = (
      (await (await json(mine, "/api/crm/link", { id })).json()) as any
    ).url as string;
    expect((await open(mine, link)).status).toBe(200);
    // An app given no storage has no such route, one given another storage does not know this one's folder, and a storage only provided as a service is not served.
    const theirs = track(
      Brick.App({ services: [Brick.Service("plain")], requestLogging: false }),
    );
    expect((await open(theirs, link)).status).toBe(404);
    expect((await open(serve(localFiles(), false), link)).status).toBe(404);
    expect((await open(serve(localFiles()), link)).status).toBe(403);
  });

  it("keeps tenants apart through in(tenant)", async () => {
    const app = serve(localFiles());
    const { id } = (await (
      await json(app, "/api/crm/attach", { text: "acme's" }, "acme")
    ).json()) as { id: string };
    const read = (org: string) =>
      json(app, "/api/crm/read", { id }, org).then((r) => r.json());
    expect(await read("acme")).toEqual({ text: "acme's" });
    expect(await read("globex")).toEqual({ text: null });
  });

  it("refuses a storage that Brick.App({ files }) cannot serve", () => {
    expect(() =>
      Brick.App({ services: [], files: [{ kind: "file" } as never] }),
    ).toThrow("Brick.App({ files }) takes file storages");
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

  it("expires a link on the Effect clock, so TestClock ends it", async () => {
    const files = localFiles();
    const statuses = await run(
      Effect.gen(function* () {
        const { fetch } = yield* TestApp;
        const acme = files.in("acme");
        const { id } = yield* acme.put(new Blob(["x"]));
        const link = yield* acme.url(id, { expiresInMs: 60_000 });
        const open = () =>
          Effect.promise(() => fetch(link)).pipe(
            Effect.map((response) => response.status),
          );
        const fresh = yield* open();
        yield* TestClock.adjust("59 seconds");
        const nearly = yield* open();
        yield* TestClock.adjust("2 seconds");
        return { fresh, nearly, expired: yield* open() };
      }).pipe(
        Effect.provide(TestApp.layer({ services: [crm()], files: [files] })),
      ),
    );
    expect(statuses).toEqual({ fresh: 200, nearly: 200, expired: 403 });
  });

  it("refuses an expired, tampered or foreign token", async () => {
    const { files, dir, app: served } = app();
    const acme = files.in("acme");
    const { id } = await run(acme.put(new Blob(["x"])));
    const key = `files/${digest("acme")}/${id}`;
    const d = digest(dir);
    const route = (token: string) =>
      open(served, `${Brick.LOCAL_FILES_ROUTE}?token=${token}`);
    const signed = (expiresAt: number) =>
      signFileLink(dir, {
        dirDigest: d,
        key,
        expiresAt,
        disposition: "attachment",
      });
    expect((await route(await signed(Date.now() + 60_000))).status).toBe(200);
    expect((await route(await signed(Date.now() - 1))).status).toBe(403);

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
        (await route(await signFileLink(dir, { ...claims, dirDigest: other })))
          .status,
      ).toBe(403);
    // Each directory has its own key: another directory's key cannot sign for this one.
    expect(
      (await route(await signFileLink(join(root, "other-dir"), claims))).status,
    ).toBe(403);
  });

  it("refuses a .brick-link-key that is not 32 bytes, so no one signs with an empty key", async () => {
    const { files, dir, app: served } = app();
    const acme = files.in("acme");
    const { id } = await run(
      acme.put(new Blob(["<script></script>"]), { contentType: "text/html" }),
    );
    const keyFile = join(dir, ".brick-link-key");
    writeFileSync(keyFile, "");
    expect(await failure(acme.url(id))).toContain(keyFile);
    const payload = Buffer.from(
      JSON.stringify({
        dirDigest: digest(dir),
        key: `files/${digest("acme")}/${id}`,
        expiresAt: Date.now() + 60_000,
        disposition: "inline",
      }),
    ).toString("base64url");
    const forged = createHmac("sha256", Buffer.alloc(0))
      .update(payload)
      .digest("base64url");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await open(
        served,
        `${Brick.LOCAL_FILES_ROUTE}?token=${payload}.${forged}`,
      );
      expect(response.status).toBe(500);
    } finally {
      log.mockRestore();
    }
    expect(readFileSync(keyFile).length).toBe(0);
  });

  it("makes its key on a filesystem without hard links, and leaves no draft behind", async () => {
    const noLinks = spyOn(fsPromises, "link").mockRejectedValue(
      Object.assign(new Error("operation not supported"), { code: "ENOTSUP" }),
    );
    try {
      const { files, dir, app: served } = app();
      const acme = files.in("acme");
      const { id } = await run(acme.put(new Blob(["x"])));
      const link = await run(acme.url(id));
      expect((await open(served, link)).status).toBe(200);
      expect(
        readdirSync(dir).filter((name) => name.startsWith(".brick-link-key")),
      ).toEqual([".brick-link-key"]);
      expect(readFileSync(join(dir, ".brick-link-key")).length).toBe(32);
    } finally {
      noLinks.mockRestore();
    }
  });

  it("keeps a directory it makes out of git, from the first file on", async () => {
    const { files, dir } = app();
    const acme = files.in("acme");
    // Two at once: one of them makes the directory.
    await run(
      Effect.all(
        [1, 2].map(() => acme.put(new Blob(["x"]))),
        { concurrency: 2 },
      ),
    );
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    writeFileSync(join(dir, ".gitignore"), "mine\n");
    const { id } = await run(acme.put(new Blob(["x"])));
    await run(acme.url(id));
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("mine\n");
  });

  it("ignores the whole directory it makes when a link is signed at the same time", async () => {
    // Which one makes the directory is a race: without the fix, about half of the rounds ignored only the key.
    for (let round = 0; round < 30; round++) {
      const { files, dir } = app();
      const acme = files.in("acme", { ids: "key" });
      await run(
        Effect.all([acme.put(new Blob(["x"]), { id: "a" }), acme.url("b")], {
          concurrency: 2,
        }),
      );
      expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    }
  });

  it("ignores only its key in a directory that was there, which may hold files the app commits", async () => {
    const { files, dir } = app();
    mkdirSync(dir, { recursive: true });
    const acme = files.in("acme");
    const { id } = await run(acme.put(new Blob(["x"])));
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
    await run(acme.url(id));
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(
      ".brick-link-key*\n",
    );
  });

  it("writes no key when it checks a link before any link was made", async () => {
    const { dir, app: served } = app();
    mkdirSync(dir, { recursive: true });
    const payload = Buffer.from(
      JSON.stringify({
        dirDigest: digest(dir),
        key: "files/x",
        expiresAt: Date.now() + 60_000,
        disposition: "attachment",
      }),
    ).toString("base64url");
    const response = await open(
      served,
      `${Brick.LOCAL_FILES_ROUTE}?token=${payload}.AAAA`,
    );
    expect(response.status).toBe(403);
    expect(readdirSync(dir)).toEqual([]);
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
    while (!(await signFileLink(dir, { ...mine, expiresAt })).endsWith("AA"))
      expiresAt++;
    const [payload, mac] = (
      await signFileLink(dir, { ...mine, expiresAt })
    ).split(".");
    const response = await open(
      served,
      `${Brick.LOCAL_FILES_ROUTE}?token=${payload}.${tampered(mac!)}`,
    );
    expect(response.status).toBe(403);
  });

  it("answers a signed link for a directory it was told of, and 404 for a file that is not there", async () => {
    const dir = join(root, "some-dir");
    const token = await signFileLink(dir, {
      dirDigest: digest(dir),
      key: "files/x",
      expiresAt: Date.now() + 60_000,
      disposition: "attachment",
    });
    const response = await localFilesRoute(new Set([dir]))(
      new Request(`http://localhost${Brick.LOCAL_FILES_ROUTE}?token=${token}`),
    );
    expect(response.status).toBe(404);
  });

  it("serves nothing outside the directory: no `..`, no symlink", async () => {
    const { dir, app: served } = app();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "backup");
    writeFileSync(`${outside}.type`, "text/plain");
    await run(
      Brick.Storage({ driver: Brick.s3({ local: dir }) })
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
      const token = await signFileLink(dir, {
        dirDigest: digest(dir),
        key,
        expiresAt: Date.now() + 60_000,
        disposition: "attachment",
      });
      const response = await open(
        served,
        `${Brick.LOCAL_FILES_ROUTE}?token=${token}`,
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
    expect((await get(served, Brick.LOCAL_FILES_ROUTE)).status).toBe(403);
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

/**
 * A stand-in for S3. It also does multipart: `uploads` says what happened to each, `failPart` makes one part answer 500,
 * and `partDelayMs` makes each part slow. Paths stay as they came on the wire, percent-encoded.
 */
function fakeS3(status?: number, failPart?: number, partDelayMs = 0) {
  const objects = new Map<string, { body: ArrayBuffer; type: string }>();
  const requests: { method: string; path: string }[] = [];
  /** Objects removed by a DELETE, not the aborts of uploads. */
  const deleted: string[] = [];
  const uploads = {
    started: 0,
    parts: [] as number[],
    completed: 0,
    aborted: 0,
    open: new Set<string>(),
    inFlight: 0,
    maxInFlight: 0,
  };
  const pending = new Map<string, Map<number, ArrayBuffer>>();
  const types = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      const uploadId = url.searchParams.get("uploadId");
      requests.push({ method: request.method, path });
      if (status) return new Response("<Error/>", { status });
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        const id = `upload-${++uploads.started}`;
        uploads.open.add(id);
        pending.set(id, new Map());
        types.set(id, request.headers.get("content-type") ?? "");
        return new Response(
          `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      if (request.method === "PUT" && uploadId) {
        const number = Number(url.searchParams.get("partNumber"));
        uploads.maxInFlight = Math.max(uploads.maxInFlight, ++uploads.inFlight);
        const body = await request.arrayBuffer();
        if (partDelayMs) await Bun.sleep(partDelayMs);
        uploads.inFlight--;
        if (number === failPart)
          return new Response("<Error><Code>InternalError</Code></Error>", {
            status: 500,
          });
        uploads.parts.push(body.byteLength);
        pending.get(uploadId)!.set(number, body);
        return new Response(null, { headers: { etag: `"part-${number}"` } });
      }
      if (request.method === "POST" && uploadId) {
        const parts = [...pending.get(uploadId)!.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, part]) => part);
        objects.set(path, {
          body: await new Blob(parts).arrayBuffer(),
          type: types.get(uploadId) ?? "",
        });
        uploads.open.delete(uploadId);
        uploads.completed++;
        return new Response(
          `<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>`,
        );
      }
      if (request.method === "DELETE" && uploadId) {
        uploads.open.delete(uploadId);
        uploads.aborted++;
        return new Response(null, { status: 204 });
      }
      if (request.method === "PUT") {
        objects.set(path, {
          body: await request.arrayBuffer(),
          type: request.headers.get("content-type") ?? "",
        });
        return new Response(null, { status: 200 });
      }
      if (request.method === "DELETE") {
        deleted.push(path);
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
  return {
    server,
    requests,
    deleted,
    uploads,
    objects,
    endpoint: `http://localhost:${server.port}`,
  };
}

describe("the s3 driver, against a local stand-in", () => {
  it("connects and reads a Config only on a call, from the app it runs in", async () => {
    const fake = fakeS3();
    try {
      let reads = 0;
      const files = Brick.Storage({
        driver: Brick.s3({
          bucket: Config.String("S3_TEST_BUCKET"),
          endpoint: fake.endpoint,
          accessKeyId: "AK",
          secretAccessKey: Config.Redacted("S3_TEST_SECRET").pipe(
            Config.map((secret) => (reads++, secret)),
          ),
        }),
      });
      expect(fake.requests).toHaveLength(0);
      expect(reads).toBe(0);
      const get = files.in("acme").get(crypto.randomUUID());
      const withEnv = (env: Record<string, string>) =>
        run(
          Effect.provide(
            get,
            ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
          ),
        );
      expect(
        await withEnv({ S3_TEST_BUCKET: "b", S3_TEST_SECRET: "SK" }),
      ).toBeUndefined();
      expect(reads).toBe(1);
      expect(fake.requests).toHaveLength(1);
      await expect(withEnv({ S3_TEST_BUCKET: "b" })).rejects.toThrow(
        "Missing required config: S3_TEST_SECRET",
      );
    } finally {
      fake.server.stop(true);
    }
  });

  it("puts under the prefix and tenant, reads, deletes, and presigns a download", async () => {
    const fake = fakeS3();
    try {
      const files = Brick.Storage({
        driver: Brick.s3({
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
      // Bun encodes the key, so the tenant's own `%20` is `%2520` on the wire.
      const key = `/crm-uploads/files/acme%2520corp/${stored.id}`;
      expect(fake.requests).toEqual([{ method: "PUT", path: key }]);
      const blob = await run(acme.get(stored.id));
      expect(await blob?.text()).toBe("%PDF");
      expect(blob?.type).toBe("application/pdf");
      expect(await run(files.in("globex").get(stored.id))).toBeUndefined();

      const url = new URL(
        await run(acme.url(stored.id, { download: "Q3.pdf" })),
      );
      expect(url.origin).toBe(fake.endpoint);
      expect(url.pathname).toBe(key);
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
      const files = Brick.Storage({
        driver: Brick.s3({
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
    const acme = Brick.Storage({
      driver: Brick.s3({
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
      const files = Brick.Storage({ driver: Brick.s3(options) });
      expect(
        await failure(files.in("crm-backups").get(crypto.randomUUID())),
      ).toContain("s3(): no bucket");
      expect(
        await failure(files.in("acme").url(crypto.randomUUID())),
      ).toContain("s3(): no bucket");
      process.env.S3_BUCKET = "from-env";
      const fromEnv = Brick.Storage({ driver: Brick.s3(options) });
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
    const files = Brick.Storage({
      driver: Brick.s3({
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
      expect(() => Brick.s3({ prefix })).toThrow("prefix must not");
  });
});

const MiB = 1024 * 1024;
/** A cap no test body reaches. */
const BIG = 100 * 1024 * MiB;
/** `total` bytes in chunks of `chunk`, made as the stream is read; `hash` sees every byte. */
function body(total: number, chunk = MiB) {
  const hash = createHash("sha256");
  const chunks = {
    *[Symbol.iterator]() {
      for (let at = 0, n = 0; at < total; at += chunk, n++) {
        const part = new Uint8Array(Math.min(chunk, total - at)).fill(n % 251);
        hash.update(part);
        yield part;
      }
    },
  };
  return { stream: Stream.fromIterable(chunks), hash };
}
const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
};
const s3Files = (fake: { endpoint: string }, options = {}) =>
  Brick.Storage({
    driver: Brick.s3({
      bucket: "crm-uploads",
      prefix: "files/",
      endpoint: fake.endpoint,
      region: "us-east-1",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      ...options,
    }),
  });

describe("inline links", () => {
  it("presigns an S3 link with the expiry and disposition asked, attachment by default", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme");
      const id = crypto.randomUUID();
      await run(
        acme.put(new Blob(["%PDF"]), { id, contentType: "application/pdf" }),
      );
      const query = async (options: object) =>
        new URL(await run(acme.url(id, options))).searchParams;
      expect((await query({})).get("response-content-disposition")).toBe(
        "attachment",
      );
      const inline = await query({
        disposition: "inline",
        expiresInMs: 90_000,
        download: "Q3 é.pdf",
      });
      expect(inline.get("X-Amz-Expires")).toBe("90");
      expect(inline.get("response-content-disposition")).toBe(
        `inline; filename="Q3 _.pdf"; filename*=UTF-8''Q3%20%C3%A9.pdf`,
      );
      expect(
        (await query({ disposition: "inline" })).get(
          "response-content-disposition",
        ),
      ).toBe("inline");
      expect(
        await failure(acme.url(id, { disposition: "download" as any })),
      ).toContain("disposition must be");
    } finally {
      fake.server.stop(true);
    }
  });

  it("serves a local link inline for a PDF, and as an attachment for a page that would run on the app's origin", async () => {
    const files = localFiles();
    const app = serve(files);
    const acme = files.in("acme");
    const header = async (type: string, options: object) => {
      const { id } = await run(
        acme.put(new Blob(["x"]), { contentType: type }),
      );
      const link = await run(acme.url(id, options));
      return (await open(app, link)).headers.get("content-disposition");
    };
    const inline = { disposition: "inline", download: "a b.pdf" } as const;
    expect(await header("application/pdf", inline)).toBe(
      `inline; filename="a b.pdf"; filename*=UTF-8''a%20b.pdf`,
    );
    expect(await header("image/png", { disposition: "inline" })).toBe("inline");
    for (const type of [
      "text/html",
      "TEXT/HTML; charset=utf-8",
      "image/svg+xml",
      "application/xhtml+xml",
      "application/xml",
      "text/javascript",
    ])
      expect(await header(type, inline)).toStartWith("attachment; filename=");
    expect(await header("application/pdf", {})).toBe("attachment");
  });
});

describe("inline allowlist", () => {
  const inline = { disposition: "inline", download: "a.bin" } as const;
  const safe = [
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "text/plain; charset=utf-8",
    "audio/mpeg",
    "video/mp4",
    "IMAGE/PNG",
    " image/png ",
  ];
  const active = [
    "text/html",
    "TEXT/HTML; charset=utf-8",
    " text/html",
    "text/html ",
    "\ttext/html",
    "text/xsl",
    "text/xml",
    "text/css",
    "text/javascript",
    "x/y, text/html",
    "image/png, text/html",
    "image/png;a=b, text/html",
    "text/plain, text/html",
    "multipart/x-mixed-replace",
    "image/svg+xml",
    "image/svg+xml; charset=utf-8",
    "application/xhtml+xml",
    "application/xml",
    "application/javascript",
    "application/json",
    "application/octet-stream",
    "image/bmp",
    "video/x-foo+xml",
    "text",
    "",
  ];

  it("serves a local link inline for the allowed types only, whatever the stored type looks like, and never lets a browser sniff", async () => {
    const files = localFiles();
    const dir = join(root, `store-${dirs}`);
    const app = serve(files);
    const acme = files.in("acme");
    const folder = join(dir, "files", digest("acme"));
    const answer = async (type: string, written?: string) => {
      const { id } = await run(
        acme.put(new Blob(["x"]), { contentType: type }),
      );
      // A file an older version stored keeps whatever type it had.
      if (written !== undefined)
        writeFileSync(join(folder, `${id}.type`), written);
      const response = await open(app, await run(acme.url(id, inline)));
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      return response.headers.get("content-disposition")!.split(";")[0];
    };
    for (const type of safe) {
      expect(await answer(type)).toBe("inline");
      expect(await answer("text/html", type)).toBe("inline");
    }
    for (const type of active) {
      expect(await answer(type)).toBe("attachment");
      expect(await answer("image/png", type)).toBe("attachment");
    }
    // `put` trims, lowercases, and turns a value that is not one type into octet-stream.
    const stored = (contentType: string) =>
      run(acme.put(new Blob(["x"]), { contentType })).then(
        (f) => f.contentType,
      );
    expect(await stored(" Text/HTML ")).toStartWith("text/html");
    expect(await stored("x/y, text/html")).toBe("application/octet-stream");
    expect(await stored("image/png;a=b, text/html")).toBe(
      "application/octet-stream",
    );
    expect(await stored("nonsense")).toBe("application/octet-stream");
  });

  it("presigns an S3 inline link by the stored type, naming that type, and downgrades the rest to attachment", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      const put = (name: string, type: string) =>
        fake.objects.set(`/crm-uploads/files/acme/${name}`, {
          body: new ArrayBuffer(1),
          type,
        });
      const query = async (id: string, options: object = inline) =>
        new URL(await run(acme.url(id, options))).searchParams;
      let n = 0;
      for (const type of safe) {
        put(`s${++n}`, type);
        const link = await query(`s${n}`);
        expect(link.get("response-content-disposition")).toStartWith("inline;");
        expect(link.get("response-content-type")).toBe(
          type.split(";")[0]!.trim().toLowerCase(),
        );
      }
      for (const type of active) {
        put(`a${++n}`, type);
        const link = await query(`a${n}`);
        expect(link.get("response-content-disposition")).toStartWith(
          "attachment;",
        );
        expect(link.get("response-content-type")).toBeNull();
      }
      // No such object, or no inline asked: nothing to show inline, and no HEAD for an attachment.
      expect(
        (await query("missing")).get("response-content-disposition"),
      ).toStartWith("attachment;");
      const before = fake.requests.length;
      expect((await query("s1", {})).get("response-content-disposition")).toBe(
        "attachment",
      );
      expect(fake.requests).toHaveLength(before);
      expect(
        fake.requests.filter((r) => r.method === "HEAD").length,
      ).toBeGreaterThan(0);
    } finally {
      fake.server.stop(true);
    }
  });
});

describe("keys on the wire and on disk", () => {
  it("keeps a key encoded on the wire, so it cannot add a parameter, cut itself short, or meet another tenant's", async () => {
    const fake = fakeS3();
    try {
      const files = s3Files(fake);
      const id = crypto.randomUUID();
      await run(files.in("a/b").put(new Blob(["x"]), { id }));
      await run(
        files.in("a", { ids: "key" }).put(new Blob(["y"]), { id: `b/${id}` }),
      );
      await run(
        files
          .in("acme", { ids: "key" })
          .put(new Blob(["z"]), { id: "q?x=1#y%2e+w/ü" }),
      );
      expect(fake.requests.map((r) => r.path)).toEqual([
        `/crm-uploads/files/a%252Fb/${id}`,
        `/crm-uploads/files/a/b/${id}`,
        "/crm-uploads/files/acme/q%3Fx%3D1%23y%252e%2Bw/%C3%BC",
      ]);
      expect([...fake.objects.keys()]).toHaveLength(3);
    } finally {
      fake.server.stop(true);
    }
  });

  it("refuses a name that would collide with the driver's own files, in any case, and a name too long for a file", async () => {
    const files = localFiles();
    const acme = files.in("acme", { ids: "key" });
    await run(
      acme.put(new Blob(["<b>x</b>"]), { id: "x", contentType: "text/html" }),
    );
    await run(acme.put(new Blob(["y"]), { id: "y" }));
    for (const id of [
      "x.TYPE",
      "x.Type",
      "y.type/z",
      "y.TYPE/z",
      "a/b.part",
      "a/b.PART/c",
      "trailing.",
      "trailing ",
      "a. /b",
      "a".repeat(201),
      "a".repeat(300),
      "é".repeat(101),
    ]) {
      expect(await failure(acme.put(new Blob(["other"]), { id }))).toContain(
        "not a valid file id",
      );
      expect(await run(acme.get(id))).toBeUndefined();
      await run(acme.delete(id));
      expect((await Effect.runPromise(Effect.flip(acme.url(id))))._tag).toBe(
        "NotFound",
      );
    }
    // x kept its own type, and y can still be replaced.
    expect((await run(acme.get("x")))?.type).toStartWith("text/html");
    await run(acme.put(new Blob(["y2"]), { id: "y" }));
    expect(await (await run(acme.get("y")))?.text()).toBe("y2");
    const longest = `${"a".repeat(100)}/${"é".repeat(100)}`;
    await run(acme.put(new Blob(["long"]), { id: longest }));
    await run(
      acme.putStream(Stream.make(new Uint8Array(1)), {
        id: longest,
        maxBytes: 10,
      }),
    );
    expect((await run(acme.get(longest)))?.size).toBe(1);
  });

  it("keeps the old file and its type when a local putStream cannot write the type", async () => {
    const files = localFiles();
    const folder = join(root, `store-${dirs}`, "files", digest("acme"));
    const acme = files.in("acme", { ids: "key" });
    await run(
      acme.put(new Blob(["old"]), { id: "k", contentType: "text/plain" }),
    );
    const write = Bun.write;
    const full = spyOn(Bun, "write").mockImplementation(((
      path: any,
      ...rest: any[]
    ) =>
      /\.type\.[0-9a-f]+\.part$/.test(String(path))
        ? Promise.reject(new Error("ENOSPC"))
        : (write as any)(path, ...rest)) as any);
    try {
      expect(
        await failure(
          acme.putStream(Stream.make(new Uint8Array([1, 2])), {
            id: "k",
            maxBytes: 10,
            contentType: "image/png",
          }),
        ),
      ).toContain("ENOSPC");
    } finally {
      full.mockRestore();
    }
    const kept = await run(acme.get("k"));
    expect(await kept?.text()).toBe("old");
    expect(kept?.type).toStartWith("text/plain");
    expect(readdirSync(folder).sort()).toEqual(["k", "k.type"]);
  });
});

describe("existing keys and chosen ids", () => {
  const bad = [
    "",
    "/a",
    "a/",
    "a//b",
    ".",
    "..",
    "../a",
    "a/..",
    "a/../b",
    "a/./b",
    "a\\b",
    "..\\a",
    "a\u0000b",
    "a\nb",
    "a\tb",
    "a\u007fb",
    "a\u0085b",
    "a\ud800b",
    "a".repeat(1100),
  ];
  const good = [
    "invoices/2024/a.pdf",
    "a b/ü.pdf",
    "%2e%2e/x",
    "..a",
    ".hidden",
    "x.type.pdf",
  ];

  it("refuses each traversal form, and never reaches another tenant's key", async () => {
    const fake = fakeS3();
    try {
      for (const driver of [localFiles(), s3Files(fake)]) {
        const acme = driver.in("acme", { ids: "key" });
        const globex = driver.in("globex", { ids: "key" });
        await run(acme.put(new Blob(["acme's"]), { id: "k/a" }));
        for (const id of [...bad, "../acme/k/a", `../${digest("acme")}/k/a`]) {
          expect(await failure(globex.put(new Blob(["x"]), { id }))).toContain(
            "not a valid file id",
          );
          expect(await run(globex.get(id))).toBeUndefined();
          await run(globex.delete(id));
          expect(
            (await Effect.runPromise(Effect.flip(globex.url(id))))._tag,
          ).toBe("NotFound");
        }
        expect(await run(globex.get("k/a"))).toBeUndefined();
        expect(await (await run(acme.get("k/a")))?.text()).toBe("acme's");
      }
    } finally {
      fake.server.stop(true);
    }
  });

  it("refuses the names the local driver keeps beside a file", async () => {
    const files = localFiles().in("acme", { ids: "key" });
    for (const id of ["a.type", "dir/a.part"])
      expect(await failure(files.put(new Blob(["x"]), { id }))).toContain(
        "not a valid file id",
      );
  });

  it("stores, reads, links and deletes a chosen key on disk, under the tenant's folder", async () => {
    const files = localFiles();
    const dir = join(root, `store-${dirs}`);
    const acme = files.in("acme", { ids: "key" });
    for (const id of good) {
      const stored = await run(
        acme.put(new Blob([id]), { id, contentType: "text/plain" }),
      );
      expect(stored.id).toBe(id);
      expect(existsSync(join(dir, "files", digest("acme"), id))).toBe(true);
      expect(await (await run(acme.get(id)))?.text()).toBe(id);
      await run(acme.url(id));
      await run(acme.delete(id));
      expect(await run(acme.get(id))).toBeUndefined();
    }
    // A UUID is a key too, and a put without an id still makes one.
    const { id } = await run(acme.put(new Blob(["x"])));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Replaces the file that is there.
    await run(acme.put(new Blob(["one"]), { id: "k" }));
    await run(acme.put(new Blob(["two"]), { id: "k" }));
    expect(await (await run(acme.get("k")))?.text()).toBe("two");
  });

  it("changes nothing by default: only UUIDs, and a chosen id must be one", async () => {
    const acme = localFiles().in("acme");
    expect(
      await failure(acme.put(new Blob(["x"]), { id: "invoices/a.pdf" })),
    ).toContain("not a valid file id");
    const id = crypto.randomUUID();
    expect((await run(acme.put(new Blob(["x"]), { id }))).id).toBe(id);
    expect(await run(acme.get("invoices/a.pdf"))).toBeUndefined();
    expect(
      () => acme && localFiles().in("acme", { ids: "any" as any }),
    ).toThrow('ids must be "uuid" or "key"');
  });

  it("adopts an object already in the bucket, at the tenant's folder", async () => {
    const fake = fakeS3();
    try {
      fake.objects.set("/crm-uploads/files/acme/legacy/Report%201.pdf", {
        body: new TextEncoder().encode("%PDF-old").buffer as ArrayBuffer,
        type: "application/pdf",
      });
      const acme = s3Files(fake).in("acme", { ids: "key" });
      const blob = await run(acme.get("legacy/Report 1.pdf"));
      expect(await blob?.text()).toBe("%PDF-old");
      expect(blob?.type).toBe("application/pdf");
      expect(
        await run(
          s3Files(fake).in("globex", { ids: "key" }).get("legacy/Report 1.pdf"),
        ),
      ).toBeUndefined();
      const url = new URL(
        await run(acme.url("legacy/Report 1.pdf", { disposition: "inline" })),
      );
      expect(url.pathname).toBe(
        "/crm-uploads/files/acme/legacy/Report%201.pdf",
      );
      await run(acme.put(new Blob(["new"]), { id: "legacy/b.pdf" }));
      expect(fake.requests.at(-1)).toEqual({
        method: "PUT",
        path: "/crm-uploads/files/acme/legacy/b.pdf",
      });
    } finally {
      fake.server.stop(true);
    }
  });
});

describe("streaming writes", () => {
  it("uploads a body larger than a part in parts, and reads it back whole", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme");
      const total = 2 * S3_PART_SIZE + 3 * MiB;
      const { stream, hash } = body(total);
      const stored = await run(
        acme.putStream(stream, {
          maxBytes: BIG,
          contentType: "application/zip",
        }),
      );
      expect(stored).toMatchObject({
        size: total,
        contentType: "application/zip",
      });
      // 19 chunks of 1 MiB became 3 parts: the body was never held whole.
      expect(fake.uploads).toMatchObject({
        started: 1,
        completed: 1,
        aborted: 0,
      });
      expect([...fake.uploads.parts].sort((a, b) => b - a)).toEqual([
        S3_PART_SIZE,
        S3_PART_SIZE,
        3 * MiB,
      ]);
      expect(fake.uploads.open.size).toBe(0);
      const blob = await run(acme.get(stored.id));
      expect(blob?.type).toBe("application/zip");
      expect(blob?.size).toBe(total);
      expect(
        createHash("sha256")
          .update(new Uint8Array(await blob!.arrayBuffer()))
          .digest("hex"),
      ).toBe(hash.digest("hex"));
    } finally {
      fake.server.stop(true);
    }
  });

  it("sends a body smaller than a part, or none, in one request", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      const small = await run(
        acme.putStream(
          Stream.fromIterable([new Uint8Array([1, 2]), new Uint8Array([3])]),
          { maxBytes: BIG, id: "small" },
        ),
      );
      expect(small).toEqual({
        id: "small",
        size: 3,
        contentType: "application/octet-stream",
      });
      expect(
        new Uint8Array(await (await run(acme.get("small")))!.arrayBuffer()),
      ).toEqual(new Uint8Array([1, 2, 3]));
      const empty = await run(
        acme.putStream(Stream.empty, { maxBytes: BIG, id: "empty" }),
      );
      expect(empty.size).toBe(0);
      expect((await run(acme.get("empty")))?.size).toBe(0);
      expect(fake.uploads.aborted).toBe(0);
      expect(fake.uploads.open.size).toBe(0);
    } finally {
      fake.server.stop(true);
    }
  });

  it("aborts the upload when a part fails, and leaves no file", async () => {
    const fake = fakeS3(undefined, 2);
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      const { stream } = body(3 * S3_PART_SIZE);
      expect(
        await failure(acme.putStream(stream, { maxBytes: BIG, id: "big" })),
      ).toContain("S3 failed writing a file");
      await until(() => fake.uploads.open.size === 0);
      expect(fake.uploads).toMatchObject({ completed: 0, aborted: 1 });
      expect(await run(acme.get("big"))).toBeUndefined();
    } finally {
      fake.server.stop(true);
    }
  });

  it("fails with the stream's own error, and leaves no file and no open upload", async () => {
    class Boom {
      readonly _tag = "Boom";
    }
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      const { stream } = body(S3_PART_SIZE + 2 * MiB);
      const failing = Stream.concat(stream, Stream.fail(new Boom()));
      const error = await Effect.runPromise(
        Effect.flip(acme.putStream(failing, { maxBytes: BIG, id: "cut" })),
      );
      expect(error).toBeInstanceOf(Boom);
      expect(fake.uploads.open.size).toBe(0);
      expect(await run(acme.get("cut"))).toBeUndefined();
      // The failure came before the first part went out: nothing was left.
      const early = await Effect.runPromise(
        Effect.flip(
          acme.putStream(Stream.fail(new Boom()), {
            maxBytes: BIG,
            id: "early",
          }),
        ),
      );
      expect(early).toBeInstanceOf(Boom);
      expect(await run(acme.get("early"))).toBeUndefined();
    } finally {
      fake.server.stop(true);
    }
  });

  it("aborts the upload when the effect is interrupted, even while the stream waits, and leaves the old file", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      await run(acme.put(new Blob(["old"]), { id: "stuck" }));
      const { stream } = body(S3_PART_SIZE + MiB);
      const fiber = Effect.runFork(
        acme.putStream(Stream.concat(stream, Stream.never), {
          maxBytes: BIG,
          id: "stuck",
        }),
      );
      await until(() => fake.uploads.parts.length >= 1);
      await Effect.runPromise(Fiber.interrupt(fiber));
      // The S3 client sends the abort as it gives up: nothing is left open, and nothing was completed.
      await until(() => fake.uploads.open.size === 0);
      expect(fake.uploads).toMatchObject({ completed: 0, aborted: 1 });
      expect(await (await run(acme.get("stuck")))?.text()).toBe("old");
      expect(fake.deleted).toEqual([]);
    } finally {
      fake.server.stop(true);
    }
  });

  it("keeps the old file when a replacement stream fails", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      await run(acme.put(new Blob(["old"]), { id: "k" }));
      const { stream } = body(S3_PART_SIZE + 2 * MiB);
      expect(
        await Effect.runPromise(
          Effect.flip(
            acme.putStream(
              Stream.concat(stream, Stream.fail("boom" as const)),
              {
                maxBytes: BIG,
                id: "k",
              },
            ),
          ),
        ),
      ).toBe("boom");
      await until(() => fake.uploads.aborted === 1);
      expect(fake.uploads).toMatchObject({
        started: 1,
        completed: 0,
        open: new Set(),
      });
      expect(await (await run(acme.get("k")))?.text()).toBe("old");
      expect(fake.deleted).toEqual([]);
    } finally {
      fake.server.stop(true);
    }
  });

  it("does not let an interrupted attempt touch a retry on the same id", async () => {
    const fake = fakeS3(undefined, undefined, 150);
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      const { stream } = body(2 * S3_PART_SIZE);
      const first = Effect.runFork(
        acme.putStream(Stream.concat(stream, Stream.never), {
          maxBytes: BIG,
          id: "same",
        }),
      );
      await until(() => fake.uploads.inFlight > 0);
      // Effect.timeout and Effect.retry on a chosen id: the retry starts as soon as the first is interrupted.
      await Effect.runPromise(Fiber.interrupt(first));
      const retried = await run(
        acme.putStream(Stream.make(new Uint8Array(100)), {
          maxBytes: BIG,
          id: "same",
        }),
      );
      expect(retried.size).toBe(100);
      // The first attempt's abort comes after the retry has stored its file, and leaves it alone.
      await until(() => fake.uploads.open.size === 0);
      await Bun.sleep(300);
      expect((await run(acme.get("same")))?.size).toBe(100);
      expect(fake.uploads.completed).toBe(0);
      expect(fake.deleted).toEqual([]);
    } finally {
      fake.server.stop(true);
    }
  });

  it("keeps three parts in flight at once", async () => {
    const fake = fakeS3(undefined, undefined, 200);
    try {
      const acme = s3Files(fake).in("acme");
      const { stream } = body(6 * S3_PART_SIZE);
      await run(acme.putStream(stream, { maxBytes: BIG }));
      expect(fake.uploads.maxInFlight).toBe(3);
    } finally {
      fake.server.stop(true);
    }
  });

  it("stops a stream that is longer than maxBytes, and stores nothing", async () => {
    const fake = fakeS3();
    try {
      const acme = s3Files(fake).in("acme", { ids: "key" });
      await run(acme.put(new Blob(["old"]), { id: "k" }));
      const over = await Effect.runPromise(
        Effect.flip(
          acme.putStream(body(3 * S3_PART_SIZE).stream, {
            maxBytes: 2 * S3_PART_SIZE,
            id: "k",
          }),
        ),
      );
      expect(over).toMatchObject({
        _tag: "StorageError",
        message: expect.stringContaining("longer than maxBytes"),
      });
      await until(() => fake.uploads.aborted === 1);
      expect(fake.uploads.completed).toBe(0);
      expect(await (await run(acme.get("k")))?.text()).toBe("old");
      // A body of exactly maxBytes is stored.
      const exact = await run(
        acme.putStream(body(S3_PART_SIZE).stream, {
          maxBytes: S3_PART_SIZE,
          id: "exact",
        }),
      );
      expect(exact.size).toBe(S3_PART_SIZE);
      for (const maxBytes of [undefined, 0, -1, 1.5, Number.NaN, Infinity])
        expect(
          await failure(
            acme.putStream(Stream.empty, { maxBytes: maxBytes as any }),
          ),
        ).toContain("needs maxBytes");
    } finally {
      fake.server.stop(true);
    }
  });

  it("runs the stream in the caller's context, so TestClock moves it", async () => {
    const acme = localFiles().in("acme");
    const stored = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          acme.putStream(
            Stream.fromEffect(
              Effect.sleep("1 hour").pipe(Effect.as(new Uint8Array(4))),
            ),
            { maxBytes: BIG },
          ),
        );
        yield* Effect.yieldNow;
        yield* Effect.promise(() => Bun.sleep(50));
        yield* TestClock.adjust("1 hour");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(stored.size).toBe(4);
  });

  it("refuses an id that is not valid, before it reads the stream", async () => {
    let read = false;
    const acme = localFiles().in("acme");
    const stream = Stream.fromIterable({
      *[Symbol.iterator]() {
        read = true;
        yield new Uint8Array(1);
      },
    });
    expect(
      await failure(acme.putStream(stream, { maxBytes: BIG, id: "../x" })),
    ).toContain("not a valid file id");
    expect(read).toBe(false);
  });

  it("streams to disk in local mode, replacing a file only when the whole body arrived", async () => {
    const files = localFiles();
    const dir = join(root, `store-${dirs}`);
    const acme = files.in("acme", { ids: "key" });
    const folder = join(dir, "files", digest("acme"));
    const total = 3 * S3_PART_SIZE + 5;
    const { stream, hash } = body(total, 3 * MiB);
    const stored = await run(
      acme.putStream(stream, {
        maxBytes: BIG,
        id: "docs/big.bin",
        contentType: "image/png",
      }),
    );
    expect(stored).toEqual({
      id: "docs/big.bin",
      size: total,
      contentType: "image/png",
    });
    const blob = await run(acme.get("docs/big.bin"));
    expect(blob?.type).toBe("image/png");
    expect(
      createHash("sha256")
        .update(new Uint8Array(await blob!.arrayBuffer()))
        .digest("hex"),
    ).toBe(hash.digest("hex"));
    expect(readdirSync(join(folder, "docs")).sort()).toEqual([
      "big.bin",
      "big.bin.type",
    ]);

    // A failed replacement leaves the old file, and no draft.
    await run(acme.put(new Blob(["old"]), { id: "k" }));
    const failing = Stream.concat(
      Stream.make(new Uint8Array([1])),
      Stream.fail("cut" as const),
    );
    expect(
      await Effect.runPromise(
        Effect.flip(acme.putStream(failing, { maxBytes: BIG, id: "k" })),
      ),
    ).toBe("cut");
    expect(await (await run(acme.get("k")))?.text()).toBe("old");
    expect(readdirSync(folder).sort()).toEqual(["docs", "k", "k.type"]);

    // A failed first write leaves nothing.
    await Effect.runPromise(
      Effect.flip(acme.putStream(failing, { maxBytes: BIG, id: "new/k" })),
    );
    expect(readdirSync(join(folder, "new"))).toEqual([]);
    expect(await run(acme.get("new/k"))).toBeUndefined();

    const empty = await run(
      acme.putStream(Stream.empty, { maxBytes: BIG, id: "empty" }),
    );
    expect(empty.size).toBe(0);
    expect((await run(acme.get("empty")))?.size).toBe(0);
  });

  it("leaves no draft on disk when the effect is interrupted", async () => {
    const files = localFiles();
    const folder = join(root, `store-${dirs}`, "files", digest("acme"));
    const acme = files.in("acme", { ids: "key" });
    const fiber = Effect.runFork(
      acme.putStream(
        Stream.concat(Stream.make(new Uint8Array(1024)), Stream.never),
        { maxBytes: BIG, id: "stuck" },
      ),
    );
    await until(() => existsSync(folder) && readdirSync(folder).length > 0);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await until(() => readdirSync(folder).length === 0);
    expect(await run(acme.get("stuck"))).toBeUndefined();
  });

  it("lets go of each chunk once it is written, on both drivers", async () => {
    const fake = fakeS3();
    try {
      for (const driver of [localFiles(), s3Files(fake)]) {
        const total = 160;
        const refs: WeakRef<Uint8Array>[] = [];
        let alive = -1;
        async function* chunks() {
          for (let i = 0; i < total; i++) {
            const chunk = new Uint8Array(MiB).fill(i % 251);
            refs.push(new WeakRef(chunk));
            yield chunk;
            // Halfway through, count the chunks from before the last 80: a part holds at most a few dozen.
            if (i === total / 2 + 80 - 1) {
              await Bun.sleep(20);
              Bun.gc(true);
              alive = refs
                .slice(0, total / 2 - 1)
                .filter((r) => r.deref()).length;
            }
          }
        }
        await run(
          driver
            .in("acme")
            .putStream(Stream.fromAsyncIterable(chunks(), String), {
              maxBytes: BIG,
            }),
        );
        expect(alive).toBe(0);
      }
    } finally {
      fake.server.stop(true);
    }
  });

  it("fails putStream on a driver that cannot stream", async () => {
    const driver = { ...Brick.s3({ local: join(root, "nostream") }) } as any;
    delete driver.writeStream;
    expect(
      await failure(
        (Brick.Storage({ driver }) as Brick.FileStorage)
          .in("acme")
          .putStream(Stream.empty, { maxBytes: BIG }),
      ),
    ).toContain("cannot stream");
  });
});
