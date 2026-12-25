import { afterAll, afterEach, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Brick from "../src";
import { serveOnFreePorts } from "./ports";

serveOnFreePorts();

// A temp folder that goes with the tests, and all that they and the processes they start with `process.env` left in
// it: a process that is killed removes nothing itself. Under --parallel each file has its own.
const shared = process.env.TMPDIR;
const temp = mkdtempSync(join(tmpdir(), "brick-tests-"));
process.env.TMPDIR = temp;
afterAll(() => {
  if (shared === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = shared;
  rmSync(temp, { recursive: true, force: true });
});

// Tests in one process define the same service names again, so each starts with an empty registry.
afterEach(Brick.resetGlobalRegistry);
// Restores every `spyOn`, so a test need not put back the console it silenced.
afterEach(() => mock.restore());
