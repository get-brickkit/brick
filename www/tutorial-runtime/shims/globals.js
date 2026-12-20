// Globals core reads outside node: imports. The worker imports this module first.
import { Buffer } from "buffer";

const started = performance.now();
globalThis.Buffer ??= Buffer;
globalThis.process ??= {
  env: {},
  uptime: () => (performance.now() - started) / 1000,
  platform: "browser",
  versions: {},
};
