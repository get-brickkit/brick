import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import { devApplication } from "../src/dev-application";
import { detach, launch } from "../src/lifecycle";
import { prodServer, startWorker } from "../src/runner";
import { CLI, capture, freePort, waitFor, waitForOutput } from "./helpers";

setDefaultTimeout(60_000); // The tests start processes.

const fixture = (name: string) =>
  new URL(`./fixtures/${name}.ts`, import.meta.url).pathname;

function createNote(port: number, service: string) {
  return fetch(`http://localhost:${port}/api/${service}/note`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "hello" }),
  });
}

const handlers = (signal: "SIGINT" | "SIGTERM") => process.listeners(signal);
const posix = it.skipIf(process.platform === "win32");
let apps: { shutdown(): Promise<void> }[] = [];
let before = { int: handlers("SIGINT"), term: handlers("SIGTERM") };

beforeEach(() => {
  before = { int: handlers("SIGINT"), term: handlers("SIGTERM") };
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown();
  // The runner installs signal handlers; drop the ones a test added.
  for (const listener of handlers("SIGTERM"))
    if (!before.term.includes(listener)) process.off("SIGTERM", listener);
  for (const listener of handlers("SIGINT"))
    if (!before.int.includes(listener)) process.off("SIGINT", listener);
});

describe("event delivery in the runner", () => {
  it("brick start delivers an event after an HTTP write, and exits after finishing deliveries", async () => {
    const port = freePort();
    const app: any = await launch(
      prodServer({ entry: fixture("events-prod"), port }),
    ).ready;
    apps.push(app);
    const { received } = await import(fixture("events-prod"));

    const response = await createNote(port, "events_prod_service");
    expect(response.status).toBe(200);
    await waitFor(() => received.some((payload: any) => payload.row));
    expect(received.find((payload: any) => payload.row)).toMatchObject({
      id: 1,
      row: { id: 1, body: "hello" },
    });

    expect(handlers("SIGTERM")).toHaveLength(before.term.length + 1);
    expect(handlers("SIGINT")).toHaveLength(before.int.length + 1);
    // Not `once`: a signal that finds no handler left would kill the process before it exits.
    const exit = spyOn(process, "exit").mockImplementation((() => {}) as never);
    try {
      process.emit("SIGTERM");
      await waitFor(() => exit.mock.calls.length > 0);
      expect(exit).toHaveBeenCalledWith(0);
      // The signal shut it down; an app cannot be stopped twice.
      apps.splice(apps.indexOf(app), 1);
      expect(handlers("SIGTERM")).toHaveLength(before.term.length + 1);
    } finally {
      exit.mockRestore();
    }
  });

  it("brick start delivers events that were already pending when it booted", async () => {
    const { seedPending, received } = await import(
      fixture("events-prod-pending")
    );
    seedPending();
    const port = freePort();
    const app: any = await launch(
      prodServer({ entry: fixture("events-prod-pending"), port }),
    ).ready;
    apps.push(app);
    await waitFor(() => received.some((payload: any) => payload.seeded));
  });

  it("brick worker delivers pending events without listening on a port", async () => {
    const { seedPending, received } = await import(fixture("events-worker"));
    seedPending();
    const app: any = await startWorker({ entry: fixture("events-worker") });
    apps.push(app);
    await waitFor(() => received.some((payload: any) => payload.seeded));
    expect(app.server).toBeFalsy();
    expect(handlers("SIGTERM")).toHaveLength(before.term.length + 1);
  });

  for (const args of [["worker"], ["start", "--role", "worker"]])
    posix(
      `brick ${args.join(" ")} runs in the worker role: delivers, runs schedules, serves no HTTP`,
      async () => {
        const port = freePort();
        const child = Bun.spawn(
          [process.execPath, CLI, ...args, fixture("worker-role")],
          {
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, BRICK_ROLE: undefined, PORT: String(port) },
          },
        );
        const { read, finished } = capture(child);
        try {
          for (const line of [
            "role: worker",
            "delivered: evt_role",
            "scheduled: tick",
          ])
            await waitForOutput(read, line);
          expect(read()).not.toContain("API Gateway");
          await expect(
            fetch(`http://localhost:${port}/_health`),
          ).rejects.toThrow();
        } finally {
          child.kill("SIGKILL");
          await child.exited;
          await finished;
        }
      },
    );

  it("brick worker refuses an app that only records events", async () => {
    await expect(
      startWorker({ entry: fixture("events-record-only") }),
    ).rejects.toThrow("only records events");
  });

  it("brick dev delivers events that were already pending when it booted", async () => {
    const { seedPending, received } = await import(fixture("events-dev"));
    seedPending();
    const port = freePort();
    const app: any = await detach(
      devApplication({ entry: fixture("events-dev"), port }),
    );
    apps.push(app);
    await waitFor(() => received.some((payload: any) => payload.seeded));
  });

  it("brick dev delivers an event after an HTTP write", async () => {
    const port = freePort();
    const app: any = await detach(
      devApplication({ entry: fixture("events-dev-http"), port }),
    );
    apps.push(app);
    const { received } = await import(fixture("events-dev-http"));

    const response = await createNote(port, "events_dev_http_service");
    expect(response.status).toBe(200);
    await waitFor(() => received.some((payload: any) => payload.row));
    expect(received.find((payload: any) => payload.row)).toMatchObject({
      row: { body: "hello" },
    });
  });
});

describe("signals", () => {
  for (const mode of ["drain", "timeout"] as const)
    posix(
      `brick dev exits after its supervisor is killed (${mode})`,
      async () => {
        const port = freePort();
        const child = Bun.spawn(
          [process.execPath, fixture("dev-signal"), String(port)],
          {
            detached: true,
            stdout: "pipe",
            stderr: "inherit",
            env: {
              ...process.env,
              BRICK_TEST_DELIVERY_MS: mode === "drain" ? "1000" : "never",
            },
          },
        );
        const { read, finished } = capture(child);
        const groupExited = () => {
          try {
            process.kill(-child.pid, 0);
            return false;
          } catch (error) {
            const code =
              error instanceof Error && "code" in error ? error.code : "";
            // macOS answers EPERM while the last member waits to be reaped.
            if (code === "EPERM") return false;
            if (code === "ESRCH") return true;
            throw error;
          }
        };
        try {
          await waitForOutput(read, "delivery started ");
          const sent = performance.now();
          child.kill("SIGKILL");
          await child.exited;
          await waitFor(groupExited);
          await finished;
          if (mode === "drain") expect(read()).toContain("delivery finished");
          else {
            expect(read()).not.toContain("delivery finished");
            expect(performance.now() - sent).toBeGreaterThan(2500);
          }
        } finally {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
          await child.exited;
          await finished;
        }
      },
    );

  posix("a dev worker without IPC drains on SIGINT", async () => {
    const port = freePort();
    const child = Bun.spawn(
      [
        process.execPath,
        new URL("../src/dev-worker.ts", import.meta.url).pathname,
        JSON.stringify({
          entry: fixture("events-dev-signal"),
          port,
          telemetry: false,
        }),
      ],
      {
        stdout: "pipe",
        stderr: "inherit",
        env: { ...process.env, BRICK_TEST_DELIVERY_MS: "1000" },
      },
    );
    const { read, finished } = capture(child);
    try {
      await waitForOutput(read, "delivery started ");
      child.kill("SIGINT");
      await waitFor(() => child.exitCode !== null);
      expect(await child.exited).toBe(0);
      await finished;
      expect(read()).toContain("delivery finished");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      await finished;
    }
  });

  posix(
    "a dev worker drains a delivery that its entry started while loading",
    async () => {
      const port = freePort();
      const child = Bun.spawn(
        [
          process.execPath,
          new URL("../src/dev-worker.ts", import.meta.url).pathname,
          JSON.stringify({
            entry: fixture("events-dev-loading"),
            port,
            telemetry: false,
          }),
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      const { read, finished } = capture(child);
      try {
        await waitForOutput(read, "delivery started");
        const sent = performance.now();
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
        expect(performance.now() - sent).toBeLessThan(3000);
        await finished;
        expect(read()).toContain("delivery finished");
        expect(read()).not.toContain("API Gateway");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        await finished;
      }
    },
  );

  posix(
    "a dev worker exits and says so when its events fail to stop",
    async () => {
      const port = freePort();
      const child = Bun.spawn(
        [
          process.execPath,
          new URL("../src/dev-worker.ts", import.meta.url).pathname,
          JSON.stringify({
            entry: fixture("events-dev-failing-stop"),
            port,
            telemetry: false,
          }),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const { read, finished } = capture(child);
      try {
        await waitForOutput(read, "entry loading");
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
        await finished;
        expect(read()).toContain(
          "[Brick-TS] Could not stop the events: close failed",
        );
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        await finished;
      }
    },
  );

  for (const mode of ["drain", "force", "timeout"] as const)
    posix(`brick dev handles process-group signals (${mode})`, async () => {
      const port = freePort();
      const child = Bun.spawn(
        [process.execPath, fixture("dev-signal"), String(port)],
        {
          detached: true,
          stdout: "pipe",
          stderr: "inherit",
          env: {
            ...process.env,
            BRICK_TEST_DELIVERY_MS: mode === "drain" ? "1000" : "60000",
          },
        },
      );
      const { read, finished } = capture(child);
      try {
        await waitForOutput(read, "delivery started ");
        const sent = performance.now();
        process.kill(-child.pid, "SIGINT");
        if (mode === "force") {
          await Bun.sleep(150);
          expect(child.exitCode).toBeNull();
          // Two signals sent close together may arrive as one, so send until one is the second.
          while (child.exitCode === null) {
            try {
              process.kill(-child.pid, "SIGINT");
            } catch {
              break; // It exited since.
            }
            await Bun.sleep(150);
          }
        }
        expect(await child.exited).toBe(mode === "force" ? 130 : 0);
        await finished;
        if (mode === "drain") expect(read()).toContain("delivery finished");
        else {
          expect(read()).not.toContain("delivery finished");
          expect(performance.now() - sent).toBeLessThan(
            // Neither waits for the delivery, and a forced exit not even for the 3 seconds a delivery gets.
            mode === "force" ? 3000 : 30_000,
          );
          if (mode !== "force")
            expect(performance.now() - sent).toBeGreaterThan(2500);
        }
      } finally {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
        await child.exited;
        await finished;
      }
    });

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    posix(
      `exits with ${code} at a second ${signal}, without waiting for deliveries`,
      async () => {
        const child = Bun.spawn([process.execPath, fixture("signal-twice")], {
          stdout: "pipe",
        });
        const { read } = capture(child);
        try {
          await waitForOutput(read, "ready");
          child.kill(signal);
          // Two signals sent at once may arrive as one.
          await waitForOutput(read, "stopping");
          child.kill(signal);
          // Its deliveries never finish, so it exits only if it does not wait for them.
          expect(await child.exited).toBe(code);
        } finally {
          child.kill("SIGKILL");
        }
      },
    );
});
