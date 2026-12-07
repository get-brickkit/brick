import { describe, it, expect, spyOn } from "bun:test";
import { Effect, Schema } from "effect";
import { brick, defineService } from "@brickkit/core";
import { startDevServer } from "../src/runner";
import { printBanner } from "../src/serve";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { freePort } from "./helpers";

describe("startDevServer", () => {
  it("needs an entry", async () => {
    await expect(startDevServer({ port: freePort() })).rejects.toThrow(
      "brick dev needs an app entry",
    );
  });

  it("should fail when entry is provided but not found", async () => {
    await expect(
      startDevServer({ entry: "does-not-exist.ts", port: freePort() }),
    ).rejects.toThrow(/Entry file not found: .*does-not-exist\.ts/);
  });

  it("watches the entry's folder, not folders named after the working directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "brick-watch-"));
    const entry = path.join(root, "server", "app.ts");
    await Bun.write(entry, "export {};");
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      const dev = (await startDevServer({ entry, port: freePort() })) as {
        stop(): void;
      };
      dev.stop();
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
    // The working directory here has a src folder of its own.
    expect(lines.find((line) => line.includes("Watching"))).toEndWith(
      `Watching for changes in: ${path.join(root, "server")}`,
    );
  });

  it("refuses a dashboard on the app's port, when PORT sets it too", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "brick-port-"));
    const filename = path.join(root, "app.ts");
    await Bun.write(filename, "export {};");
    const previous = process.env.PORT;
    process.env.PORT = "9400";
    try {
      await expect(
        startDevServer({ entry: filename, dashboard: {} }),
      ).rejects.toThrow("dashboard port must differ from the API port");
    } finally {
      if (previous === undefined) delete process.env.PORT;
      else process.env.PORT = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("the banner lists the routes the server mounts, not shadowed ones", async () => {
  const service = defineService("banner");
  for (const name of ["first", "shadowed"])
    service.action({
      name,
      method: "GET",
      path: "/same",
      execute: () => Effect.succeed(name),
    });
  const app = brick({ services: [service], requestLogging: false });
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  try {
    printBanner(app, { label: "Test", port: 4000 });
  } finally {
    log.mockRestore();
    await app.stop();
  }
  expect(lines.filter((line) => line.includes("/same"))).toEqual([
    "     -> GET    /api/banner/same",
  ]);
});

it("the banner lists each socket under its service", async () => {
  const service = defineService("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { said: Schema.String },
    handlers: { say: ({ input, socket }) => socket.send("said", input) },
  });
  const app = brick({ services: [service], requestLogging: false });
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  try {
    printBanner(app, { label: "Test", port: 4000 });
  } finally {
    log.mockRestore();
    await app.stop();
  }
  const at = lines.indexOf("   • chat (0 actions)");
  expect(lines[at + 1]).toBe("     -> WS     /api/chat/live");
});
