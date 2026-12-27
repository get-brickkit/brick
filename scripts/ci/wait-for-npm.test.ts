import { describe, expect, it } from "bun:test";
import { runScript } from "./run-script.ts";

describe.concurrent("the wait for npm", () => {
  /** Runs the script on Node, as the workflow does, against an npm that gives each tarball one answer per poll; the last one repeats. */
  async function wait(
    specs: string,
    answers: Record<string, number[]>,
    env: Record<string, string> = {},
  ) {
    const asked: Record<string, number> = {};
    const npm = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        const poll = (asked[pathname] = (asked[pathname] ?? 0) + 1);
        const given = answers[pathname] ?? [404];
        return new Response(null, { status: given[poll - 1] ?? given.at(-1) });
      },
    });
    try {
      const result = await runScript("wait-for-npm.ts", [specs], {
        program: "node",
        env: {
          NPM_REGISTRY: npm.url.origin,
          NPM_POLL_SECONDS: "0.01",
          ...env,
        },
      });
      return { ...result, asked };
    } finally {
      await npm.stop(true);
    }
  }
  const CORE = "/@brickkit/core/-/core-1.2.3-beta.0.tgz";
  const CLI = "/@brickkit/cli/-/cli-1.2.3-beta.0.tgz";
  const SPECS = "@brickkit/core@1.2.3-beta.0 @brickkit/cli@1.2.3-beta.0";

  it("ends when every tarball is there, through a 404 and an error of npm", async () => {
    const { code, asked } = await wait(SPECS, {
      [CORE]: [200],
      [CLI]: [404, 503, 404, 200],
    });
    expect({ code, asked }).toEqual({
      code: 0,
      asked: { [CORE]: 1, [CLI]: 4 },
    });
  });

  it("stops at its limit, names what is missing and says how to go on", async () => {
    const { code, text } = await wait(
      SPECS,
      { [CORE]: [200] },
      { NPM_LIMIT_SECONDS: "0.05" },
    );
    expect(code).toBe(1);
    expect(text).toContain("the tarball of @brickkit/cli@1.2.3-beta.0 (404).");
    expect(text).toContain("Re-run failed jobs");
  });

  it("keeps waiting when it cannot reach npm, and ends when it can", async () => {
    let requests = 0;
    const npm = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          if (++requests === 1) socket.terminate();
          else
            socket.end(
              "HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            );
        },
      },
    });
    try {
      const { code, text } = await runScript(
        "wait-for-npm.ts",
        ["@brickkit/core@1.2.3"],
        {
          program: "node",
          env: {
            NPM_REGISTRY: `http://127.0.0.1:${npm.port}`,
            NPM_POLL_SECONDS: "0.01",
          },
        },
      );
      expect(text).toContain(
        "Waiting for the tarball of @brickkit/core@1.2.3 (fetch failed",
      );
      expect({ code, requests }).toEqual({ code: 0, requests: 2 });
    } finally {
      npm.stop(true);
    }
  });

  it("refuses no package, and one without a version", async () => {
    for (const specs of ["", "@brickkit/core"])
      expect(await wait(specs, {})).toMatchObject({ code: 1, asked: {} });
  });
});
