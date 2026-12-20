import { check, checks, expect } from "@/tutorial/checks";

interface Note {
  id: string;
  title: string;
  ownerId: string;
}
interface Page {
  items: Note[];
}

const alice = { authorization: "Bearer alice-token" };
const bob = { authorization: "Bearer bob-token" };

export default checks([
  check("A call without a token answers 401", async (api) => {
    const reply = await api.post("/api/notes/note/query", {});
    expect(reply).toHaveStatus(
      401,
      "A call with no token was let in. Is Authenticated in the service's middleware, and does resolve fail with Unauthorized?",
    );
  }),
  check("A call with an unknown token answers 401", async (api) => {
    const reply = await api.post(
      "/api/notes/note/query",
      {},
      { authorization: "Bearer nope" },
    );
    expect(reply).toHaveStatus(
      401,
      "Only the tokens in users should sign a caller in.",
    );
  }),
  check("Alice creates a note that she owns", async (api) => {
    const reply = await api.post(
      "/api/notes/note",
      { title: "Groceries", body: "Milk" },
      alice,
    );
    expect(reply).toHaveStatus(200, "Alice's token should be accepted.");
    expect((reply.body as Note).ownerId).toBe(
      "alice",
      "The note should record its owner. Set data.ownerId in beforeCreate, and read ownerId in fields.",
    );
  }),
  check("Alice lists her note", async (api) => {
    const reply = await api.post("/api/notes/note/query", {}, alice);
    expect(reply).toHaveStatus(200);
    expect((reply.body as Page).items.map((note) => note.title)).toEqual([
      "Groceries",
    ]);
  }),
  check("Bob lists no notes", async (api) => {
    const reply = await api.post("/api/notes/note/query", {}, bob);
    expect(reply).toHaveStatus(200);
    expect((reply.body as Page).items).toEqual(
      [],
      "Bob sees Alice's notes. Does scope filter by the actor's id?",
    );
  }),
  check("Bob cannot read Alice's note by id", async (api) => {
    const created = await api.post(
      "/api/notes/note",
      { title: "Secret", body: "Hidden" },
      alice,
    );
    const reply = await api.get(
      `/api/notes/note/${(created.body as Note).id}`,
      bob,
    );
    expect(reply).toHaveStatus(
      404,
      "Bob should get 404 for a note that is not his.",
    );
  }),
]);
