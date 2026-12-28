import { afterEach, beforeEach, expect, test } from "bun:test";

import { once } from "../src/lib/once";

const had = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    value: {},
    configurable: true,
  });
});
afterEach(() => {
  if (had) Object.defineProperty(globalThis, "window", had);
  else Reflect.deleteProperty(globalThis, "window");
});

test("the browser asks once, also for two calls at the same time", async () => {
  let asked = 0;
  const load = once(async () => ++asked);
  expect(await Promise.all([load(), load()])).toEqual([1, 1]);
  expect(await load()).toBe(1);
});

test("a failed try is asked again", async () => {
  let asked = 0;
  const load = once(async () => {
    if (++asked === 1) throw new Error("offline");
    return asked;
  });
  await expect(load()).rejects.toThrow("offline");
  expect(await load()).toBe(2);
});

test("the server asks each time", async () => {
  Reflect.deleteProperty(globalThis, "window");
  let asked = 0;
  const load = once(async () => ++asked);
  await load();
  expect(await load()).toBe(2);
});
