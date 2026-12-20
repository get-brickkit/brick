import { check, checks, expect } from "@/tutorial/checks";

const alice = { authorization: "Bearer alice-token" };
const bob = { authorization: "Bearer bob-token" };
const note = { title: "Groceries", body: "Milk" };

export default checks([
  check("Three notes in a minute are allowed", async (api) => {
    for (let call = 1; call <= 3; call++)
      expect(await api.post("/api/notes/note", note, alice)).toHaveStatus(
        200,
        `Call ${call} of 3 was refused. Is max 3, and does the app have a storage?`,
      );
  }),
  check("The fourth answers 429 RATE_LIMITED", async (api) => {
    const reply = await api.post("/api/notes/note", note, alice);
    expect(reply).toHaveStatus(
      429,
      "The fourth call was let through. Add rateLimit to the resource: { create: { per: 'actor', max: 3, windowMs: 60_000 } }.",
    );
    expect((reply.body as { code: string }).code).toBe("RATE_LIMITED");
    expect(reply.headers["retry-after"] !== undefined).toBe(
      true,
      "The answer should carry a Retry-After header.",
    );
  }),
  check("Bob is counted on his own", async (api) => {
    expect(await api.post("/api/notes/note", note, bob)).toHaveStatus(
      200,
      "Bob was limited by Alice's calls. Use per: 'actor', not a fixed key.",
    );
  }),
  check("Reading is not limited", async (api) => {
    expect(await api.post("/api/notes/note/query", {}, alice)).toHaveStatus(
      200,
      "Only create should be limited. Put the limit under create.",
    );
  }),
]);
