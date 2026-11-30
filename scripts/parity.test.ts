import { expect, it } from "bun:test";
import parity from "../packages/effect/parity.json";

// Both versions must grow together: a new public export in one must be ported
// to the other, or recorded in packages/effect/parity.json with the reason.
it("keeps @brickkit/core and @brickkit/effect exports in step", async () => {
  const classic = new Set([
    ...Object.keys(await import("../packages/core/src/index.ts")),
    ...Object.keys(await import("../packages/crud/src/index.ts")),
  ]);
  const effect = new Set(
    Object.keys(await import("../packages/effect/src/index.ts")),
  );
  const classicOnly = [...classic].filter((name) => !effect.has(name)).sort();
  const effectOnly = [...effect].filter((name) => !classic.has(name)).sort();
  expect(classicOnly).toEqual(Object.keys(parity.classicOnly).sort());
  expect(effectOnly).toEqual(Object.keys(parity.effectOnly).sort());
});
