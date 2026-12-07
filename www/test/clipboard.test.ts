import { afterEach, expect, test } from "bun:test";
import { copyText } from "../src/lib/clipboard";

const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  if (original) Object.defineProperty(navigator, "clipboard", original);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

function clipboard(writeText?: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: writeText ? { writeText } : undefined,
  });
}

test("copyText writes the text and reports success", async () => {
  let written = "";
  clipboard(async (text) => void (written = text));
  expect(await copyText("bun add x")).toBe(true);
  expect(written).toBe("bun add x");
});

test("copyText reports failure when the permission is denied", async () => {
  clipboard(() =>
    Promise.reject(new DOMException("denied", "NotAllowedError")),
  );
  expect(await copyText("x")).toBe(false);
});

test("copyText reports failure when the Clipboard API is missing", async () => {
  clipboard();
  expect(await copyText("x")).toBe(false);
});
