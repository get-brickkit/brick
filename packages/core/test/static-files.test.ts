import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Brick from "../src";
import { track } from "./helpers";

let root: string;
let dir: string;
const write = (path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "brick-static-"));
  dir = join(root, "web");
  write("index.html", "<h1>home</h1>");
  write("about/index.html", "<h1>about</h1>");
  write("logo.svg", "<svg/>");
  write("empty.txt", "");
  write("assets/app-1a2b3c4d.js", "console.log('plain')");
  write("assets/app-1a2b3c4d.js.br", "brotli");
  write("assets/app-1a2b3c4d.js.gz", "gzip");
  write("assets/frame.html", "<p>");
  write("api.json", "{}");
  write(".env", "SECRET=1");
  write(".git/config", "secret");
  write("a b%.txt", "odd name");
  writeFileSync(join(root, "outside.txt"), "secret");
  mkdirSync(join(root, "web-private"));
  writeFileSync(join(root, "web-private/key.txt"), "secret");
  symlinkSync(join(root, "outside.txt"), join(dir, "leak.txt"));
  symlinkSync(root, join(dir, "up"));
  symlinkSync(join(root, "web-private"), join(dir, "private"));
  symlinkSync(join(dir, "logo.svg"), join(dir, "icon.svg"));
  write("releases/v2", "<h1>v2</h1>");
  symlinkSync(join(dir, "releases/v2"), join(dir, "current.html"));
  // A compressed file is a file of the folder too.
  write("page.txt", "page");
  symlinkSync(join(root, "outside.txt"), join(dir, "page.txt.gz"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const page = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
const make = (options: Partial<Brick.StaticOptions> = {}) =>
  track(
    Brick.App({
      services: [],
      requestLogging: false,
      static: { dir, spa: true, immutable: "/assets/", ...options },
    }),
  );
const ask = (
  app: Brick.App,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) => app.fetch(new Request(`http://localhost${path}`, { method, headers }));

describe("Brick.App({ static })", () => {
  it("serves a file with its type and size, for GET and HEAD", async () => {
    const app = make();
    for (const [path, type, text] of [
      ["/", "text/html;charset=utf-8", "<h1>home</h1>"],
      ["/index.html", "text/html;charset=utf-8", "<h1>home</h1>"],
      ["/about/", "text/html;charset=utf-8", "<h1>about</h1>"],
      ["/logo.svg?v=2", "image/svg+xml", "<svg/>"],
      ["/icon.svg", "image/svg+xml", "<svg/>"],
      ["/empty.txt", "text/plain;charset=utf-8", ""],
      ["/a%20b%25.txt", "text/plain;charset=utf-8", "odd name"],
    ] as const)
      for (const method of ["GET", "HEAD"]) {
        const response = await ask(app, path, {}, method);
        expect([path, response.status]).toEqual([path, 200]);
        expect(response.headers.get("content-type")).toBe(type);
        expect(response.headers.get("content-length")).toBe(
          String(text.length),
        );
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await response.text()).toBe(method === "GET" ? text : "");
      }
  });

  it("serves nothing outside the folder, and no dotfile", async () => {
    const app = make();
    const { port } = app.listen(0);
    // What the path answers without `static`.
    const plain = track(Brick.App({ services: [], requestLogging: false }));
    for (const path of [
      "/../outside.txt",
      "/%2e%2e/outside.txt",
      "/%2e%2e%2foutside.txt",
      "/..%5coutside.txt",
      "/..\\outside.txt",
      "/assets/..%2f..%2foutside.txt",
      "/%252e%252e/outside.txt",
      "/../web-private/key.txt",
      "/..%2fweb-private/key.txt",
      "//outside.txt",
      "/index.html%00.js",
      "/%00",
      "/%",
      "/%c0%ae%c0%ae/outside.txt",
      "/leak.txt",
      "/up/outside.txt",
      "/private/key.txt",
      "/.env",
      "/%2eenv",
      "/.git/config",
      "/%2egit%2fconfig",
      "/assets",
      `/${"x".repeat(5000)}`,
      "/logo.svg/more",
    ]) {
      const response = await ask(app, path);
      expect([path, response.status]).toEqual([path, 404]);
      expect(await response.text()).toBe(await (await ask(plain, path)).text());
      // The path as it is, which `fetch` would clean first.
      const raw = await new Promise<string>((done) => {
        let text = "";
        void Bun.connect({
          hostname: "localhost",
          port: port!,
          socket: {
            open: (socket) =>
              void socket.write(
                `GET ${path} HTTP/1.1\r\nHost: x\r\nAccept: text/html\r\nConnection: close\r\n\r\n`,
              ),
            data: (_, data) => void (text += data.toString()),
            close: () => done(text),
            end: () => done(text),
          },
        });
      });
      expect(raw).not.toContain("secret");
      expect(raw).not.toContain("SECRET");
    }
  });

  it("answers a page of the single-page app only to a navigation", async () => {
    const app = make();
    for (const path of ["/users/7", "/sites/example.com"]) {
      expect(await (await ask(app, path, page)).text()).toBe("<h1>home</h1>");
      expect((await ask(app, path, page, "HEAD")).status).toBe(200);
      // fetch(), a script and an image.
      expect((await ask(app, path, { accept: "*/*" })).status).toBe(404);
      expect(
        (await ask(app, path, { ...page, "sec-fetch-mode": "cors" })).status,
      ).toBe(404);
    }
    for (const path of [
      "/api",
      "/api/nope",
      "/API/nope",
      "/_brick/nope",
      "/assets/gone.js",
      "/.env",
    ])
      expect([path, (await ask(app, path, page)).status]).toEqual([path, 404]);
    expect((await ask(app, "/users/7", page, "POST")).status).toBe(404);
    // Off by default.
    expect((await ask(make({ spa: false }), "/users/7", page)).status).toBe(
      404,
    );
  });

  it("keeps files with a hash in the name for a year, and checks the rest", async () => {
    const app = make();
    const cache = async (path: string) =>
      (await ask(app, path)).headers.get("cache-control");
    expect(await cache("/assets/app-1a2b3c4d.js")).toBe(
      "public, max-age=31536000, immutable",
    );
    for (const path of ["/", "/logo.svg", "/api.json", "/assets/frame.html"])
      expect([path, await cache(path)]).toEqual([path, "no-cache"]);
    expect(
      (
        await ask(make({ immutable: undefined }), "/assets/app-1a2b3c4d.js")
      ).headers.get("cache-control"),
    ).toBe("no-cache");
  });

  it("answers 304 until the file changes, whatever its modification time says", async () => {
    const app = make();
    write("app.html", "version 1");
    utimesSync(join(dir, "app.html"), 0, 0);
    const first = await ask(app, "/app.html");
    const etag = first.headers.get("etag")!;
    for (const tag of [etag, etag.slice(2), `"other", ${etag}`, "*"]) {
      const again = await ask(app, "/app.html", { "if-none-match": tag });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(again.headers.get("etag")).toBe(etag);
      expect(again.headers.get("cache-control")).toBe("no-cache");
      expect(again.headers.get("vary")).toBe("Accept-Encoding");
    }
    await Bun.sleep(5);
    write("app.html", "version 2");
    utimesSync(join(dir, "app.html"), 0, 0);
    const changed = await ask(app, "/app.html", { "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe("version 2");
  });

  it("serves the compressed file beside the original when the client takes it", async () => {
    const app = make();
    const path = "/assets/app-1a2b3c4d.js";
    const etags = new Set<string | null>();
    for (const [accept, encoding, text] of [
      ["gzip, deflate, br", "br", "brotli"],
      ["GZIP;q=0.5", "gzip", "gzip"],
      ["br;q=0, gzip", "gzip", "gzip"],
      ["br;q=0.0", null, "console.log('plain')"],
      ["identity", null, "console.log('plain')"],
    ] as const) {
      const response = await ask(app, path, { "accept-encoding": accept });
      expect(response.headers.get("content-encoding")).toBe(encoding);
      expect(response.headers.get("vary")).toBe("Accept-Encoding");
      expect(response.headers.get("content-type")).toBe(
        "text/javascript;charset=utf-8",
      );
      expect(response.headers.get("content-length")).toBe(String(text.length));
      expect(await response.text()).toBe(text);
      etags.add(response.headers.get("etag"));
    }
    expect(etags.size).toBe(3);
    // Its compressed file is a link out of the folder.
    const page = await ask(app, "/page.txt", { "accept-encoding": "gzip" });
    expect(await page.text()).toBe("page");
  });

  it("loses to every route of the app and of Brick", async () => {
    const service = Brick.Service("static_app");
    service.action({
      name: "logo",
      method: "GET",
      path: "/:name",
      execute: () => Effect.succeed("action"),
    });
    const app = track(
      Brick.App({
        services: [service],
        requestLogging: false,
        static: { dir, spa: true },
        endpoints: [
          {
            method: "GET",
            path: "/logo.svg",
            handler: () => Effect.succeed("endpoint"),
          },
        ],
      }),
    );
    write("api/static_app/logo", "file");
    write("_health", "file");
    const text = async (path: string) => (await ask(app, path, page)).text();
    expect(await text("/logo.svg")).toBe("endpoint");
    expect(await text("/api/static_app/logo")).toBe("action");
    expect(await text("/_health")).toContain('"ok"');
    expect(await text("/docs")).toContain("openapi.json");
    // A HEAD is not taken over either: the app has no answer to it, as without `static`.
    expect((await ask(app, "/logo.svg", page, "HEAD")).status).toBe(404);
    app.endpoint({
      method: "GET",
      path: "/late",
      handler: () => Effect.succeed("late"),
    });
    expect(await text("/late")).toBe("late");
    expect((await ask(app, "/late", page, "HEAD")).status).toBe(404);
    expect(await text("/other")).toBe("<h1>home</h1>");
  });

  it("sends a folder's page to the path with a slash, so its relative assets load", async () => {
    const app = make();
    const { port } = app.listen(0);
    for (const [path, location] of [
      ["/about", "/about/"],
      ["/about?a=1&b=%2F", "/about/?a=1&b=%2F"],
      ["//about", "//about/"],
      ["/%61bout", "/%61bout/"],
      ["/assets/../about", "/about/"],
    ] as const) {
      const response = await ask(app, path);
      expect([path, response.status]).toEqual([path, 302]);
      // As a browser reads it: always on the same host.
      const from = new URL(`http://localhost${path}`);
      const to = new URL(response.headers.get("location")!, from);
      expect(to.host).toBe("localhost");
      expect(to.href).toBe(`http://localhost${location}`);
    }
    const followed = await fetch(`http://localhost:${port}/about?x=1`);
    expect(followed.url).toBe(`http://localhost:${port}/about/?x=1`);
    expect(await followed.text()).toBe("<h1>about</h1>");
    // A folder with no page is not a page.
    expect((await ask(app, "/releases")).status).toBe(404);
  });

  it("takes the type from the path that was asked for, not from what a link leads to", async () => {
    const response = await ask(make(), "/current.html");
    expect(response.headers.get("content-type")).toBe(
      "text/html;charset=utf-8",
    );
    expect(await response.text()).toBe("<h1>v2</h1>");
  });

  // Root reads every file.
  it.skipIf(process.getuid?.() === 0)(
    "answers an error for a file it may not read",
    async () => {
      const log = spyOn(console, "error").mockImplementation(() => {});
      write("locked.txt", "locked");
      chmodSync(join(dir, "locked.txt"), 0);
      const { port } = make().listen(0);
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(`http://localhost:${port}/locked.txt`, {
          method,
        });
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("locked");
      }
      expect(JSON.stringify(log.mock.calls.map(String))).toContain("EACCES");
      log.mockRestore();
    },
  );

  it("keeps its Vary beside the one of CORS", async () => {
    const path = "/assets/app-1a2b3c4d.js";
    const headers = {
      origin: "https://app.example.com",
      "accept-encoding": "br",
    };
    const cors = "https://app.example.com";
    const endpoint = {
      method: "GET",
      path: "/varies",
      handler: () =>
        Effect.succeed(
          new Response("ok", { headers: { vary: "Accept, ORIGIN" } }),
        ),
    } as const;
    const base = { services: [], requestLogging: false, cors } as const;
    const files = track(
      Brick.App({ ...base, static: { dir }, endpoints: [endpoint] }),
    );
    const vary = async (app: Brick.App, path: string) =>
      (await ask(app, path, headers)).headers.get("vary");
    expect(await vary(files, path)).toBe("Accept-Encoding, Origin");
    expect(await vary(files, "/_health")).toBe("Origin");
    expect(await vary(files, "/varies")).toBe("Accept, ORIGIN");
    // An app without files answers what it did.
    const plain = track(Brick.App({ ...base, endpoints: [endpoint] }));
    expect(await vary(plain, "/varies")).toBe("Origin");
    expect(await vary(plain, "/_health")).toBe("Origin");
  });

  it("reads the path as a host's prefixed router left it", async () => {
    const app = Brick.App({
      requestLogging: false,
      services: [],
      static: { dir, spa: true, immutable: "assets" },
    });
    const { handler, dispose } = HttpRouter.toWebHandler(
      Brick.layer(app).pipe(
        Layer.provide(
          Layer.effect(HttpRouter.HttpRouter)(
            HttpRouter.HttpRouter.use((router) =>
              Effect.succeed(router.prefixed("/admin")),
            ),
          ),
        ),
      ) as never,
      { disableLogger: true },
    );
    const hosted = (path: string) =>
      handler(
        new Request(`http://localhost${path}`, { headers: page }),
        Context.empty() as never,
      );
    for (const [path, status, text] of [
      ["/admin/_health", 200, "ok"],
      ["/admin/logo.svg", 200, "<svg/>"],
      ["/admin//logo.svg", 200, "<svg/>"],
      ["/admin/", 200, "<h1>home</h1>"],
      ["/admin/users/7", 200, "<h1>home</h1>"],
      ["/admin/api/nope", 404, "Not Found"],
      ["/admin/assets/gone.js", 404, "Not Found"],
      ["/admin/.env", 404, "Not Found"],
      ["/admin/%2e%2e/outside.txt", 404, ""],
    ] as const) {
      const response = await hosted(path);
      expect([path, response.status]).toEqual([path, status]);
      expect(await response.text()).toContain(text);
    }
    for (const [path, location] of [
      ["/admin/about?a=1", "/admin/about/?a=1"],
      ["/admin", "/admin/"],
    ] as const) {
      const to = (await hosted(path)).headers.get("location")!;
      expect(new URL(to, `http://localhost${path}`).href).toBe(
        `http://localhost${location}`,
      );
    }
    await dispose();
  });

  it("works over HTTP, and on the router of a host", async () => {
    const { port } = make().listen(0);
    const url = `http://localhost:${port}/assets/app-1a2b3c4d.js`;
    const plain = { headers: { "accept-encoding": "identity" } };
    const response = await fetch(url, plain);
    expect(response.headers.get("content-length")).toBe("20");
    expect(await response.text()).toBe("console.log('plain')");
    const head = await fetch(url, { ...plain, method: "HEAD" });
    expect(head.headers.get("content-length")).toBe("20");

    const app = Brick.App({
      requestLogging: false,
      services: [],
      static: { dir },
    });
    const { handler, dispose } = HttpRouter.toWebHandler(
      Layer.mergeAll(
        Brick.layer(app),
        HttpRouter.add("GET", "/host", HttpServerResponse.text("host")),
      ),
      { disableLogger: true },
    );
    const hosted = (path: string, method = "GET") =>
      handler(
        new Request(`http://localhost${path}`, { method }),
        Context.empty() as never,
      );
    expect(await (await hosted("/logo.svg")).text()).toBe("<svg/>");
    expect(
      (await hosted("/logo.svg", "HEAD")).headers.get("content-length"),
    ).toBe("6");
    expect(await (await hosted("/host")).text()).toBe("host");
    expect((await hosted("/host", "HEAD")).status).toBe(200);
    expect((await hosted("/nope")).status).toBe(404);
    await dispose();
  });

  it("refuses a setup that cannot work, and warns about a folder that is not there", async () => {
    expect(() => make({ dir: "" })).toThrow("static needs a folder");
    const everything = {
      method: "GET",
      path: "/*",
      handler: () => Effect.succeed("ok"),
    } as const;
    expect(() =>
      Brick.App({ services: [], static: { dir }, endpoints: [everything] }),
    ).toThrow("both answer every path");
    expect(() => make().endpoint(everything)).toThrow("both answer every path");

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const app = make({ dir: join(root, "not-built") });
    await app.start();
    expect(String(warn.mock.calls[0])).toContain("not-built");
    expect((await ask(app, "/", page)).status).toBe(404);
    warn.mockRestore();
  });
});
