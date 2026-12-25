import { afterEach, mock } from "bun:test";
import * as Brick from "../src";
import { serveOnFreePorts } from "./ports";

serveOnFreePorts();

// Tests in one process define the same service names again, so each starts with an empty registry.
afterEach(Brick.resetGlobalRegistry);
// Restores every `spyOn`, so a test need not put back the console it silenced.
afterEach(() => mock.restore());
