import { expect, it } from "bun:test";
import { join, resolve } from "node:path";
import {
  CLI,
  freePort,
  ownFixture,
  runCli,
  tempProject,
  waitFor,
} from "./helpers";

const root = resolve(import.meta.dir, "../../..");

for (const mode of ["dev", "start", "build"] as const)
  it(`serves typed sockets through brick ${mode}`, async () => {
    const port = freePort();
    const dir = await tempProject("socket-startup");
    const entry = await ownFixture("socket-app.ts");
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let ws: WebSocket | undefined;
    try {
      if (mode === "build") {
        const build = await runCli(
          ["build", entry, "--outdir", dir, "--port", String(port)],
          { cwd: root },
        );
        expect(build).toEqual({
          code: 0,
          stderr: "",
          stdout: expect.stringContaining("Compiled"),
        });
      }
      const args =
        mode === "build"
          ? [join(dir, "server.js")]
          : [
              CLI,
              mode,
              entry,
              "--port",
              String(port),
              ...(mode === "dev" ? ["--no-dashboard"] : []),
            ];
      child = Bun.spawn([process.execPath, ...args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PORT: String(port) },
      });
      const stdout = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      const healthy = await waitFor(
        async () =>
          child!.exitCode !== null ||
          (await fetch(`http://localhost:${port}/_health`).then(
            (response) => response.ok,
            () => false,
          )),
        8000,
      ).then(
        () => child!.exitCode === null,
        () => false,
      );
      if (!healthy) {
        child.kill();
        await child.exited;
        throw new Error(
          `Server failed to start: ${await stdout}\n${await stderr}`,
        );
      }
      ws = new WebSocket(`ws://localhost:${port}/v2/socket_fixture/live`);
      const received = new Promise<unknown>((resolve, reject) => {
        ws!.onopen = () =>
          ws!.send(JSON.stringify({ event: "echo", data: "from client" }));
        ws!.onmessage = ({ data }) => resolve(JSON.parse(String(data)));
        ws!.onerror = reject;
      });
      expect(await received).toEqual({ event: "echoed", data: "from client" });
    } finally {
      ws?.close();
      child?.kill();
      await child?.exited;
    }
  }, 30000);
