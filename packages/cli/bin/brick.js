#!/usr/bin/env bun
// `bun install` links `brick` only to a file that exists, and Git does not hold
// dist. So the command is this file, and a fresh checkout has it at once.
import { existsSync } from "node:fs";

const built = new URL("../dist/bin.js", import.meta.url);
if (!existsSync(built)) {
  console.error(
    "@brickkit/cli is not built yet. Run `bun run build` in the root of the Brick repository.",
  );
  process.exit(1);
}
await import(built.href);
