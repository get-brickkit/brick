import { onTestFinished } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { context, propagation, trace } from "@opentelemetry/api";
import { GLOBAL_SYMBOL } from "../src/protocol";
import { captureConsole } from "../src/dev-telemetry";

export const CLI = resolve(import.meta.dir, "../src/bin.ts");

const PORT_CLAIMS = join(tmpdir(), "brick-test-ports");

/** Claim a port for this process. A claim outlives its process (bun test fires no exit event), so a dead process's claim is taken over. */
function claimPort(port: number): boolean {
  const claim = join(PORT_CLAIMS, String(port));
  try {
    writeFileSync(claim, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    try {
      process.kill(Number(readFileSync(claim, "utf8")), 0);
      return false;
    } catch {
      writeFileSync(claim, String(process.pid));
      return true;
    }
  }
}

/**
 * A port nothing listens on now, for a child process to listen on later. Until
 * it does, the port is only free, so this one is kept from everything else:
 * it is below the ephemeral range, where no server on port 0 is given it, and
 * it is claimed by a file that test processes running in parallel see. Else a
 * child listening on 127.0.0.1 takes the traffic of a server another process
 * was given on port 0, as Bun's servers listen on every address.
 */
export function freePort(): number {
  mkdirSync(PORT_CLAIMS, { recursive: true });
  for (;;) {
    // Linux hands out 32768 and up for port 0, macOS 49152 and up.
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (!claimPort(port)) continue;
    try {
      Bun.serve({ port, fetch: () => new Response() }).stop(true);
      return port;
    } catch {
      // Something outside the tests listens there: keep the claim, try another.
    }
  }
}

/** Poll `check` until it holds; throws after `timeout` ms. */
export async function waitFor(
  check: () => unknown,
  timeout = 15_000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  if (await check()) return;
  throw new Error(`Timed out after ${timeout} ms waiting for ${what}`);
}

/** Wait until `read()` holds `text`; a spawned server can take seconds to start on a cold CI runner. */
export async function waitForOutput(
  read: () => string,
  text: string,
  timeout = 15_000,
): Promise<void> {
  await waitFor(() => read().includes(text), timeout).catch(() => {
    throw new Error(`No "${text}" after ${timeout} ms. Output:\n${read()}`);
  });
}

/**
 * Wait out a window in which nothing should happen. A negative check can only
 * pass by waiting, so keep these few and short.
 */
export const settle = (ms = 300) => Bun.sleep(ms);

/** A child's stdout and stderr, collected together as they arrive. */
export function capture(child: ReturnType<typeof Bun.spawn>) {
  let output = "";
  const collect = async (stream: typeof child.stdout) => {
    if (typeof stream === "number" || !stream) return;
    for await (const chunk of stream) output += new TextDecoder().decode(chunk);
  };
  const finished = Promise.all([collect(child.stdout), collect(child.stderr)]);
  return { read: () => output, finished };
}

/**
 * A new folder, removed when the test that asks for it ends: after its `finally`
 * and every `afterEach`, so what they stop is done with it. Only a test can ask.
 */
export function tempDir(prefix: string, parent = tmpdir()): string {
  const dir = mkdtempSync(join(parent, `${prefix}-`));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A `tempDir` under this package's gitignored `.brick/`, where files written
 * into it still resolve the package's dependencies (an OS temp folder would
 * not).
 */
export async function tempProject(prefix: string): Promise<string> {
  const parent = resolve(import.meta.dir, "../.brick");
  await mkdir(parent, { recursive: true });
  return tempDir(prefix, parent);
}

/**
 * A copy of a fixture in a `tempProject` folder of its own, for `brick dev`.
 * Dev restarts the app on any event in its entry's folder, and other test files
 * write to `fixtures/` and read from it (a read fires an event on macOS).
 */
export async function ownFixture(name: string): Promise<string> {
  const entry = join(await tempProject(basename(name, ".ts")), name);
  await copyFile(resolve(import.meta.dir, "fixtures", name), entry);
  return entry;
}

/** Run `brick` from source and wait for it to exit. */
export async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...options.env },
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

/**
 * No tracing, no log capture, and the real console. A tracer provider another
 * test file left registered would leave `installTracing` nothing to install.
 */
export function resetTracing(): void {
  captureConsole()();
  (globalThis as Record<symbol, unknown>)[
    Symbol.for(GLOBAL_SYMBOL.logsCapture)
  ] = undefined;
  trace.disable();
  context.disable();
  propagation.disable();
}

/** Node's [major, minor] version, or undefined when `node` is not installed. */
export function nodeVersion(): [number, number] | undefined {
  if (!Bun.which("node")) return undefined;
  const [major = 0, minor = 0] = Bun.spawnSync(["node", "--version"])
    .stdout.toString()
    .trim()
    .replace(/^v/, "")
    .split(".")
    .map(Number);
  return [major, minor];
}

/** `ok`, after saying why the tests it gates are skipped when it is false. */
export function runsIf(ok: boolean, reason: string): boolean {
  if (!ok) console.warn(`Skipping: ${reason}`);
  return ok;
}

/** A one-pixel PNG. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

/** The status line of a raw `GET /api/state`, so the Host header can be anything. */
export function raw(port: number, host: string, extra = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET /api/state HTTP/1.1\r\nHost: ${host}\r\n${extra}Connection: close\r\n\r\n`,
      );
    });
    let data = "";
    socket.on("data", (chunk) => (data += chunk.toString()));
    socket.on("end", () => resolve(data.split("\r\n")[0] ?? ""));
    socket.on("error", reject);
  });
}

/**
 * What the CLI takes for an app of `@brickkit/core`, with the workflow runs
 * its engine would show. The CLI holds no copy of that package, so it knows
 * the app by what it offers.
 */
export const effectApp = (
  runs: {
    list: (options: object) => Promise<unknown>;
    get: (id: string) => Promise<unknown>;
  },
  events?: object,
) =>
  ({
    fetch: () => new Response(),
    listen: () => {},
    architecture: () => ({}),
    clientContract: () => ({}),
    definition: { services: [], prefix: "" },
    workflowRuns: async () => runs,
    ...(events ? { events } : {}),
  }) as never;
