import { expect, test } from "bun:test";
import {
  chatFailure,
  clientKey,
  MAX_CHARACTERS,
  MAX_MESSAGES,
  MAX_QUESTION,
  messagesToSend,
  overLimit,
  readMessages,
  SEARCH_CHARACTERS,
  searchBudget,
} from "../src/lib/chat-limits";

const message = (text: string, role: "user" | "assistant" = "user") => ({
  id: "m",
  role,
  parts: [{ type: "text" as const, text }],
});
const post = (body: string) =>
  new Request("https://www.brickkit.dev/api/chat", { method: "POST", body });
const statusOf = async (body: unknown) => {
  const read = await readMessages(
    post(typeof body === "string" ? body : JSON.stringify(body)),
  );
  return read instanceof Response ? read.status : 200;
};

test("a chat body that is not one answers 400", async () => {
  for (const body of [
    "",
    "{",
    "null",
    {},
    { messages: [] },
    { messages: [{ id: "m", role: "system", parts: [] }] },
    { messages: [{ id: "m", role: "user", parts: [{ type: "file" }] }] },
    { messages: Array(MAX_MESSAGES + 1).fill(message("hi")) },
  ])
    expect(await statusOf(body)).toBe(400);
});

test("a chat body that is too long answers 413", async () => {
  const half = message("x".repeat(MAX_CHARACTERS / 2));
  expect(await statusOf({ messages: [half, half] })).toBe(200);
  expect(await statusOf({ messages: [half, half, message("x")] })).toBe(413);
  expect(await statusOf(" ".repeat(300 * 1024))).toBe(413);
});

test("a long conversation is cut to what the server takes", async () => {
  const long = Array.from({ length: 60 }, (_, index) => ({
    ...message(
      `${index} `.padEnd(5_000, "x"),
      index % 2 ? "assistant" : "user",
    ),
    parts: [
      { type: "step-start" as const },
      { type: "text" as const, text: `${index} `.padEnd(5_000, "x") },
    ],
  }));
  const sent = messagesToSend(long);
  expect(sent.length).toBe(8);
  expect(sent.at(-1)?.parts).toEqual([long.at(-1)!.parts[1]!]);
  expect(await statusOf({ messages: sent })).toBe(200);
});

test("the limit counts an IPv4 address and an IPv6 /64", () => {
  expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
  expect(clientKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2");
  expect(clientKey("2001:0db8:1:2:bbbb:1:2:3")).toBe("2001:db8:1:2");
  expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0");
  expect(clientKey("::1")).toBe("0:0:0:0");
});

test("a client over its limit gets 429, and a missing binding closes the chat outside dev", async () => {
  const seen: string[] = [];
  const limiter = {
    limit: async ({ key }: { key: string }) => {
      seen.push(key);
      return { success: seen.length < 2 };
    },
  };
  const request = new Request("https://www.brickkit.dev/api/chat", {
    headers: { "cf-connecting-ip": "203.0.113.7" },
  });
  expect(await overLimit(request, limiter, false)).toBeUndefined();
  expect((await overLimit(request, limiter, false))?.status).toBe(429);
  expect(seen).toEqual(["203.0.113.7", "203.0.113.7"]);
  expect((await overLimit(request, undefined, false))?.status).toBe(503);
  expect(await overLimit(request, undefined, true)).toBeUndefined();
});

test("parts without text count too", async () => {
  const empty = { type: "data-client", data: { location: "" } };
  const from = (parts: object[]) => ({
    messages: [{ id: "m", role: "user", parts }],
  });
  expect(await statusOf(from(Array(10).fill(empty)))).toBe(200);
  expect(await statusOf(from(Array(5_696).fill(empty)))).toBe(400);
  const long = { type: "data-client", data: { location: '"'.repeat(25_000) } };
  expect(await statusOf(from([long]))).toBe(413);
});

test("the longest question of the chat box fits", async () => {
  const [sent] = messagesToSend([
    {
      id: "m",
      role: "user",
      parts: [
        { type: "data-client", data: { location: "x".repeat(2_000) } },
        { type: "text", text: "x".repeat(MAX_QUESTION) },
      ],
    },
  ]);
  expect(await statusOf({ messages: [sent] })).toBe(200);
});

test("all searches of one request share one budget", () => {
  const within = searchBudget();
  const page = { id: 1, doc: { title: "t", content: "x".repeat(900_000) } };
  const sizes = Array.from(
    { length: 150 },
    () => JSON.stringify(within(Array(10).fill(page))).length,
  );
  expect(sizes[0]).toBeGreaterThan(50_000);
  expect(sizes.at(-1)).toBe("[]".length);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(
    SEARCH_CHARACTERS + 1_000,
  );
});

test("every refusal has a text for the visitor", () => {
  expect(chatFailure(429)).toContain("Wait a minute");
  for (const status of [400, 413, 500, 503])
    expect(chatFailure(status)).not.toBe("");
});
