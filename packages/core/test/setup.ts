import { afterEach } from "bun:test";
import { resetGlobalRegistry } from "../src";

// Tests in one process define the same service names again, so each starts with an empty registry.
afterEach(resetGlobalRegistry);
