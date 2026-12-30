import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { extractSnippets } from "../scripts/check-doc-snippets";

// Runs the files that the page "React without a framework" tells a reader to write.
const www = join(import.meta.dir, "..");
const file = join(www, "content/docs/client/react-without-a-framework.mdx");
let dir: string;
let contract: string;
let signIn: string;

beforeAll(async () => {
  mkdirSync(join(www, ".doc-snippets"), { recursive: true });
  dir = mkdtempSync(join(www, ".doc-snippets/react-"));
  for (const { title, code } of extractSnippets(
    file,
    readFileSync(file, "utf8"),
  )) {
    if (code.includes("function signIn(")) signIn = code;
    if (!title) continue;
    mkdirSync(dirname(join(dir, title)), { recursive: true });
    if (title === "_brick/contract.ts") contract = code;
    else await Bun.write(join(dir, title), code);
  }
  // The contract does not exist yet, as for a reader.
  const generated = Bun.spawnSync(
    [
      process.execPath,
      join(www, "node_modules/@brickkit/cli/bin/brick.js"),
      "gen",
      "client",
      "src/app.ts",
    ],
    { cwd: dir, stderr: "pipe" },
  );
  if (generated.exitCode) throw new Error(generated.stderr.toString());
}, 30_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const load = (path: string) => import(join(dir, path));
const as = (session?: string) =>
  new Request("http://localhost/", {
    headers: session ? { cookie: `session=${session}` } : {},
  });

describe("React without a framework", () => {
  test("shows the contract that the CLI writes", async () => {
    const written = (await load("_brick/contract.ts")).contract;
    const shown = JSON.parse(/JSON\.parse\(\s*'(.*)'/.exec(contract)![1]!);
    expect(written).toEqual(shown);
  });

  test("streams each user's own page, and refuses a guest", async () => {
    const { default: app } = await load("src/app.ts");
    const [ada, grace, guest] = await Promise.all(
      [as("s1"), as("s2"), as()].map(async (request) => {
        const response: Response = await app.fetch(request);
        return {
          status: response.status,
          type: response.headers.get("content-type"),
          body: await response.text(),
        };
      }),
    );
    expect(ada!.status).toBe(200);
    expect(ada!.body).toContain("Ada");
    expect(ada!.body).toContain("<li>Mug</li>");
    expect(ada!.body.indexOf("Loading your orders")).toBeLessThan(
      ada!.body.indexOf("Mug"),
    );
    expect(ada!.body).not.toContain("Grace");
    expect(grace!.body).toContain("&lt;/script&gt; sticker");
    expect(grace!.body).not.toContain("Mug");
    // Without a text type a browser saves the answer as a file.
    expect(guest).toEqual({
      status: 401,
      type: "text/plain; charset=utf-8",
      body: "Sign in first",
    });
  });

  test("says so when the orders fail, in place of an endless fallback", async () => {
    const { default: app } = await load("src/app.ts");
    const { page } = await load("src/page.tsx");
    const answer = app.fetch;
    const failing = spyOn(app, "fetch").mockImplementation(((
      request: Request,
    ) =>
      request.url.endsWith("/api/orders/list")
        ? Promise.resolve(Response.json({}, { status: 500 }))
        : answer(request)) as typeof fetch);
    try {
      const html = await (await page(as("s1"))).text();
      expect(html).toContain("Your orders did not load.");
    } finally {
      failing.mockRestore();
    }
  });

  test("writes state that no value can break out of", async () => {
    const { scriptJson } = await load("src/script-json.ts");
    const value = {
      a: "</script><script>alert(1)</script>",
      b: "<!-- <script>",
      c: "line\u2028paragraph\u2029end \\u003c",
    };
    const json: string = scriptJson(value);
    expect(json).not.toMatch(/[<\u2028\u2029]/);
    expect(JSON.parse(json)).toEqual(value);
    expect(new Function(`return ${json}`)()).toEqual(value);

    // As an HTML parser reads it, from the page itself.
    const { ordersPage } = await load("src/orders-page.tsx");
    expect((await ordersPage(as())).status).toBe(401);
    const texts: Record<string, string> = {};
    await new HTMLRewriter()
      .on("script", {
        element(element) {
          const id = element.getAttribute("id") ?? "other";
          texts[id] ??= "";
          this.id = id;
        },
        text(chunk) {
          texts[this.id!] += chunk.text;
        },
      } as HTMLRewriterTypes.HTMLRewriterElementContentHandlers & {
        id?: string;
      })
      .transform(await ordersPage(as("s2")))
      .text();
    expect(JSON.parse(texts.state!)).toEqual([
      { id: "o2", item: "</script> sticker" },
    ]);
  });

  test("signs in from the site's own form, and from nowhere else", async () => {
    await Bun.write(
      join(dir, "sign-in.ts"),
      `const contract = { users: { signIn: { kind: "action", config: { method: "POST", path: "/api/users/sign-in" } } } };
      export const calls: string[] = [];
      const app = { fetch: async (request) => {
        calls.push(await request.text());
        return new Response("{}", { headers: { "set-cookie": "session=s1" } });
      } };
      ${signIn}`,
    );
    const page = await load("sign-in.ts");
    const post = (origin?: string): Promise<Response> =>
      page.signIn(
        new Request("http://localhost/sign-in", {
          method: "POST",
          body: new URLSearchParams({ email: "ada@test", password: "pw" }),
          headers: origin ? { origin } : {},
        }),
      );
    for (const refused of [
      await post("https://evil.test"),
      await post("null"),
      await post(),
      await page.signIn(new Request("http://localhost/sign-in")),
    ]) {
      expect(refused.status).toBeOneOf([403, 405]);
      expect(refused.headers.getSetCookie()).toEqual([]);
    }
    expect(page.calls).toEqual([]);

    const signedIn = await post(
      process.env.SITE_ORIGIN ?? "http://localhost:4000",
    );
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.getSetCookie()).toEqual(["session=s1"]);
    expect(page.calls).toEqual(['{"email":"ada@test","password":"pw"}']);
  });

  test("builds browser code without the server", async () => {
    const built = await Bun.build({
      entrypoints: [join(dir, "src/browser.tsx")],
      target: "browser",
      metafile: true,
    });
    const inputs = Object.keys(built.metafile!.inputs).join("\n");
    expect(inputs).toContain("order-list.tsx");
    expect(inputs).not.toMatch(/src\/app\.ts|node_modules\/effect\//);
  });

  test("escapes what a user wrote in an email", async () => {
    const { receipt } = await load("src/receipt.tsx");
    const html: string = receipt({ id: "o1", item: "<b>Mug</b>" });
    expect(html).toStartWith("<!doctype html><html");
    expect(html).toContain("&lt;b&gt;Mug&lt;/b&gt;");
  });
});
