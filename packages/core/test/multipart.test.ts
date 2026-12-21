import { expect, it } from "bun:test";
import { createBrickClient } from "../src/client";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { defineTool } from "../src";
import { track } from "./helpers";

function filesApp() {
  const service = Brick.Service("files");
  service.action({
    name: "upload",
    input: Schema.Struct({
      file: Brick.UploadedFile({ maxSize: 16 }),
      attachments: Schema.optional(
        Brick.UploadedFiles({ maxSize: 16, maxItems: 4 }),
      ),
      folder: Schema.optional(Schema.String),
      copies: Schema.Number,
    }),
    output: Schema.Struct({ text: Schema.String, attachments: Schema.Number }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        const text = yield* Effect.promise(() => input.file.text());
        return {
          text: `${input.folder}/${input.file.name}:${text}x${input.copies}`,
          attachments: input.attachments?.length ?? 0,
        };
      }),
  });
  return track(Brick.App({ services: [service], requestLogging: false }));
}

const send = (app: ReturnType<typeof filesApp>, body: BodyInit | FormData) =>
  app.handle(
    new Request("http://localhost/api/files/upload", { method: "POST", body }),
  );

it("parses a multipart body into the action's input, coercing form fields", async () => {
  const app = filesApp();
  const form = new FormData();
  form.append("file", new File(["hello"], "a.txt"));
  form.append("attachments", new File(["x"], "b.txt"));
  form.append("folder", "docs");
  form.append("copies", "2");
  const response = await send(app, form);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    text: "docs/a.txt:hellox2",
    attachments: 1,
  });
});

it("reads several files under one field as a list", async () => {
  const app = filesApp();
  const form = new FormData();
  form.append("file", new File(["hello"], "a.txt"));
  form.append("attachments", new File(["1"], "1.txt"));
  form.append("attachments", new File(["2"], "2.txt"));
  form.append("copies", "1");
  expect((await (await send(app, form)).json()).attachments).toBe(2);
});

it("refuses a file over maxSize, too many files, and a missing file, with the issues", async () => {
  const app = filesApp();
  const big = new FormData();
  big.append("file", new File(["x".repeat(17)], "big.txt"));
  big.append("copies", "1");
  const tooBig = await send(app, big);
  expect(tooBig.status).toBe(400);
  expect(await tooBig.json()).toMatchObject({
    name: "ValidationError",
    status: 400,
    errors: [{ path: "/file" }],
  });

  const many = new FormData();
  many.append("file", new File(["x"], "a.txt"));
  many.append("copies", "1");
  for (let index = 0; index < 5; index++)
    many.append("attachments", new File(["x"], `${index}.txt`));
  expect((await send(app, many)).status).toBe(400);

  const missing = new FormData();
  missing.append("copies", "1");
  const response = await send(app, missing);
  expect(response.status).toBe(400);
  expect((await response.json()).errors[0].path).toBe("/file");

  const text = new FormData();
  text.append("file", "not a file");
  text.append("copies", "1");
  expect((await send(app, text)).status).toBe(400);
});

it("refuses a body over the limit before reading it", async () => {
  const app = filesApp();
  const declared = await app.handle(
    new Request("http://localhost/api/files/upload", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(2 * 1024 * 1024),
      },
      body: "never read",
    }),
  );
  expect(declared.status).toBe(413);
  expect((await declared.json()).code).toBe("PAYLOAD_TOO_LARGE");
  expect(
    app.definition.routes.find((route) => route.action === "upload")?.bodyLimit,
  ).toBe(16 + 16 * 4 + 1024 * 1024);
});

it("holds the limit for a chunked body that declares no length", async () => {
  const app = filesApp();
  const form = new FormData();
  form.append("file", new File(["x".repeat(2 * 1024 * 1024)], "big.txt"));
  form.append("copies", "1");
  const encoded = new Response(form);
  const request = new Request("http://localhost/api/files/upload", {
    method: "POST",
    headers: { "content-type": encoded.headers.get("content-type")! },
    body: encoded.body,
    duplex: "half",
  } as RequestInit);
  expect(request.headers.has("content-length")).toBe(false);
  const response = await app.handle(request);
  expect(response.status).toBe(413);
  expect((await response.json()).code).toBe("PAYLOAD_TOO_LARGE");
});

it("refuses a body that is not a multipart form", async () => {
  const app = filesApp();
  const response = await app.handle(
    new Request("http://localhost/api/files/upload", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body: "garbage",
    }),
  );
  expect(response.status).toBe(400);
});

it("takes a form from the typed client of core, as FormData", async () => {
  const app = filesApp();
  const bodies: unknown[] = [];
  const api = createBrickClient<any>({
    baseUrl: "http://localhost",
    headers: { "Content-Type": "application/json" },
    contract: {
      files: {
        upload: {
          kind: "action",
          name: "upload",
          serviceName: "files",
          config: { path: "/api/files/upload", method: "POST" },
        },
      },
    },
    fetch: (async (url: string, init: RequestInit) => {
      bodies.push(init.body);
      expect(new Headers(init.headers).has("content-type")).toBe(false);
      return app.handle(new Request(url, init));
    }) as unknown as typeof fetch,
  });
  const result = await api.files.upload({
    file: new File(["hi"], "c.txt"),
    attachments: [new File(["1"], "1.txt"), new File(["2"], "2.txt")],
    folder: "inbox",
    copies: 3,
  });
  expect(bodies[0]).toBeInstanceOf(FormData);
  expect(result).toEqual({ text: "inbox/c.txt:hix3", attachments: 2 });
});

it("decodes object and typed array fields sent beside a file", async () => {
  const service = Brick.Service("tagged");
  service.action({
    name: "tag",
    input: Schema.Struct({
      file: Brick.UploadedFile(),
      meta: Schema.fromJsonString(Schema.Struct({ label: Schema.String })),
      sizes: Schema.Array(Schema.Number),
    }),
    output: Schema.Struct({ label: Schema.String, total: Schema.Number }),
    execute: ({ input }) =>
      Effect.succeed({
        label: input.meta.label,
        total: input.sizes.reduce((sum, size) => sum + size, 0),
      }),
  });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  const form = new FormData();
  form.append("file", new File(["x"], "x.txt"));
  form.append("meta", JSON.stringify({ label: "inbox" }));
  for (const size of ["1", "2", "3"]) form.append("sizes", size);
  const response = await app.handle(
    new Request("http://localhost/api/tagged/tag", {
      method: "POST",
      body: form,
    }),
  );
  expect(await response.json()).toEqual({ label: "inbox", total: 6 });
});

it("accepts only the content types listed", async () => {
  const service = Brick.Service("images");
  service.action({
    name: "put",
    input: Schema.Struct({
      image: Brick.UploadedFile({ accept: ["image/*"] }),
    }),
    output: Schema.String,
    execute: ({ input }) => Effect.succeed(input.image.type),
  });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  const send = (name: string) => {
    const form = new FormData();
    form.append("image", new File(["x"], name));
    return app.handle(
      new Request("http://localhost/api/images/put", {
        method: "POST",
        body: form,
      }),
    );
  };
  expect(await (await send("a.png")).text()).toBe("image/png");
  expect((await send("a.txt")).status).toBe(400);
});

it("describes file fields as binary multipart in OpenAPI", () => {
  const app = filesApp();
  const body = (app.openApiDocument() as any).paths["/api/files/upload"].post
    .requestBody.content;
  expect(Object.keys(body)).toEqual(["multipart/form-data"]);
  const properties = body["multipart/form-data"].schema.properties;
  expect(properties.file).toMatchObject({ type: "string", format: "binary" });
  expect(properties.attachments).toMatchObject({
    type: "array",
    items: { type: "string", format: "binary" },
    maxItems: 4,
  });
  expect(properties.copies).toBeDefined();
});

it("takes a tuple field: it is no file, in routes and in OpenAPI", async () => {
  const service = Brick.Service("tuples");
  service.action({
    name: "pin",
    input: Schema.Struct({ at: Schema.Tuple([Schema.Number, Schema.Number]) }),
    output: Schema.Struct({ sum: Schema.Number }),
    execute: ({ input }) => Effect.succeed({ sum: input.at[0] + input.at[1] }),
  });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  const response = await app.handle(
    new Request("http://localhost/api/tuples/pin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ at: [1, 2] }),
    }),
  );
  expect(await response.json()).toEqual({ sum: 3 });
  expect((app.openApiDocument() as any).paths["/api/tuples/pin"]).toBeDefined();
});

it("keeps file input out of MCP: a tool cannot take files", () => {
  expect(() =>
    defineTool({
      name: "upload",
      input: Schema.Struct({ file: Brick.UploadedFile() }),
      execute: () => Effect.succeed("ok"),
    }),
  ).toThrow(/file fields/);
});
