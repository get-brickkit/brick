// Recording script for the wire fixtures. It is deleted when classic core is, in the swap that makes `@brickkit/effect` the new `@brickkit/core`; the fixtures it wrote stay.
//
// It is a `bun test` preload: it registers the live classic scenarios (`./record/*.ts`), then the wire tests run as usual and each `classic(...)` call in them asks classic core instead of reading a fixture. What classic answered is written to `./wire/<file>.json` when the run ends.
//
//   bun run --cwd packages/effect record:wire
import { afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RECORDER, type Recorder } from "../classic";
import { scenarios as crud } from "./record/crud";
import { scenarios as openapi } from "./record/openapi";
import { scenarios as resource } from "./record/resource";
import { scenarios as wire } from "./record/wire";

const recorder: Recorder = {
  scenarios: { ...wire, ...crud, ...resource, ...openapi },
  recorded: new Map(),
};
(globalThis as any)[RECORDER] = recorder;

/** The same JSON whatever order it was built in, so a second recording is the same bytes. */
const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, item]) => [key, sorted(item)]),
        )
      : value;

afterAll(() => {
  const dir = join(import.meta.dir, "wire");
  mkdirSync(dir, { recursive: true });
  for (const [file, entries] of recorder.recorded)
    writeFileSync(
      join(dir, `${file}.json`),
      `${JSON.stringify(sorted(entries), null, 2)}\n`,
    );
});
