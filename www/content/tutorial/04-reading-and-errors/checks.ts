import { check, checks, expect } from "@/tutorial/checks";

interface Note {
  id: string;
  title: string;
}
interface Failure {
  code: string;
  message: string;
}

export default checks([
  check("GET /api/notes/get returns a note by id", async (api) => {
    const created = await api.post("/api/notes/create", {
      title: "Groceries",
      body: "Milk",
    });
    const note = created.body as Note;
    const reply = await api.get(`/api/notes/get?id=${note.id}`);
    expect(reply).toHaveStatus(
      200,
      "GET /api/notes/get does not answer. Is the action named get, with method GET and public: true?",
    );
    expect(reply.body).toMatchObject(
      { id: note.id, title: "Groceries" },
      "The answer should be the note.",
    );
  }),
  check("An unknown id answers 404", async (api) => {
    const reply = await api.get("/api/notes/get?id=nope");
    expect(reply).toHaveStatus(
      404,
      "A note that does not exist should fail with NotFound.",
    );
    expect((reply.body as Failure).code).toBe("NOT_FOUND");
  }),
  check("The error says No such note", async (api) => {
    const reply = await api.get("/api/notes/get?id=nope");
    expect((reply.body as Failure).message).toBe(
      "No such note",
      'The message should be "No such note".',
    );
  }),
  check("A call without an id answers 400", async (api) => {
    const reply = await api.get("/api/notes/get");
    expect(reply).toHaveStatus(
      400,
      "The id is required. Is it in the input schema?",
    );
  }),
]);
