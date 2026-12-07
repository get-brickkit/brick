import { afterEach, beforeEach, expect, test } from "bun:test";

// theme.ts reads the browser globals when it runs, so stub them first.
const store = new Map<string, string>();
const dark = new Set<string>();
const win = new EventTarget();
const g = globalThis as Record<string, unknown>;
const names = [
  "window",
  "localStorage",
  "matchMedia",
  "requestAnimationFrame",
  "getComputedStyle",
  "document",
];
const saved = new Map(
  names.map((n) => [n, Object.getOwnPropertyDescriptor(g, n)]),
);
const stub = (name: string, value: unknown) =>
  Object.defineProperty(g, name, { value, configurable: true, writable: true });

beforeEach(() => {
  store.clear();
  dark.clear();
  stub("window", win);
  stub("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  stub("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false }),
  );
  stub("requestAnimationFrame", (f: () => void) => f());
  stub("getComputedStyle", () => ({}));
  stub("document", {
    documentElement: {
      classList: {
        contains: (c: string) => dark.has(c),
        toggle: (c: string, on: boolean) =>
          void (on ? dark.add(c) : dark.delete(c)),
      },
    },
    createElement: () => ({ remove() {} }),
    head: { append() {} },
  });
});
afterEach(() => {
  for (const [n, d] of saved) {
    if (d) Object.defineProperty(g, n, d);
    else delete g[n];
  }
});

function storageEvent(key: string | null) {
  return Object.assign(new Event("storage"), { key }) as StorageEvent;
}

test("a theme saved in another tab is applied and React is notified", async () => {
  const { subscribe } = await import("../src/lib/theme");
  let notified = 0;
  const off = subscribe(() => notified++);

  store.set("theme", "dark");
  win.dispatchEvent(storageEvent("theme"));
  expect(dark.has("dark")).toBe(true);
  expect(notified).toBe(1);

  // The other tab chose "system": the key is removed and the OS prefers light.
  store.delete("theme");
  win.dispatchEvent(storageEvent("theme"));
  expect(dark.has("dark")).toBe(false);
  expect(notified).toBe(2);

  // localStorage.clear() sends a null key.
  store.set("theme", "dark");
  win.dispatchEvent(storageEvent(null));
  expect(dark.has("dark")).toBe(true);
  expect(notified).toBe(3);
  off();
});

test("unrelated keys are ignored and unsubscribing removes the listener", async () => {
  const { subscribe } = await import("../src/lib/theme");
  let notified = 0;
  const off = subscribe(() => notified++);
  store.set("theme", "dark");
  win.dispatchEvent(storageEvent("other"));
  expect(notified).toBe(0);
  expect(dark.has("dark")).toBe(false);
  off();
  win.dispatchEvent(storageEvent("theme"));
  expect(notified).toBe(0);
});
