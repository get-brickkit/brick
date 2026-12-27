import { afterEach, expect, test } from "bun:test";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { lookup } from "node:dns/promises";
import { once } from "node:events";

const www = Bun.fileURLToPath(new URL("..", import.meta.url));
const started: number[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) if (isRunning(pid)) process.kill(pid);
});

function isRunning(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function until(check: () => boolean | Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await Bun.sleep(50);
  }
  return false;
}

/** Starts the preview server from a shell, which is then its parent. */
async function startPreview() {
  const free = createServer().listen(0, "localhost");
  await once(free, "listening");
  const { port } = free.address() as { port: number };
  free.close();
  await once(free, "close");

  const shell = Bun.spawn(
    [
      "sh",
      "-c",
      `node --import ./test/fixtures/slow-wrangler.mjs scripts/preview-worker.mjs --port ${port} --host localhost & echo "pid $!"; wait`,
    ],
    { cwd: www, stdout: "pipe", stderr: "inherit" },
  );
  const preview = { port, shell, output: "" };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of shell.stdout)
      preview.output += decoder.decode(chunk);
  })();
  await until(() => /pid \d+\n/.test(preview.output), 5000);
  const pid = Number(/pid (\d+)/.exec(preview.output)?.[1]);
  started.push(pid);

  const takesConnections = () =>
    new Promise<boolean>((resolve) => {
      const socket = connect(port, "localhost");
      socket.once("connect", () => (socket.destroy(), resolve(true)));
      socket.once("error", () => resolve(false));
    });
  expect(await until(takesConnections, 5000)).toBe(true);
  return { ...preview, pid, output: () => preview.output };
}

test("the port is taken before wrangler loads, and requests wait for the site", async () => {
  const { port, output } = await startPreview();
  expect(output()).not.toContain("wrangler loaded");
  // A client that waits 250 ms for the first address goes on to the second.
  const own = Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).map((entry) => entry.address),
  );
  for (const { address, family } of await lookup("localhost", { all: true })) {
    // The hosts file can name ::1 on a machine without IPv6.
    if (!own.includes(address)) continue;
    const host = family === 6 ? `[${address}]` : address;
    const response = await fetch(`http://${host}:${port}/docs`);
    expect(await response.text()).toBe("/docs");
  }
}, 20_000);

test("the server ends when the build ends while wrangler loads", async () => {
  const { pid, shell, output } = await startPreview();
  expect(output()).not.toContain("wrangler loaded");
  shell.kill();
  await shell.exited;
  expect(await until(() => !isRunning(pid), 10_000)).toBe(true);
}, 20_000);
