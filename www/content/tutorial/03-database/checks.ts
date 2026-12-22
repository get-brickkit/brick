import { check, checks, expect } from "@/tutorial/checks";

interface Note {
  id: string;
  title: string;
  createdAt: string;
}

export default checks([
  check("POST /api/notes/create stores a note", async (api) => {
    const reply = await api.post("/api/notes/create", {
      title: "Groceries",
      body: "Milk",
    });
    expect(reply).toHaveStatus(200);
    const note = reply.body as Note;
    expect(typeof note.createdAt).toBe(
      "string",
      "The note has no createdAt. Return the row that returning() gives back.",
    );
  }),
  check("GET /api/notes/list returns the notes", async (api) => {
    await api.post("/api/notes/create", { title: "Call mom", body: "Sunday" });
    const reply = await api.get("/api/notes/list");
    expect(reply).toHaveStatus(
      200,
      "GET /api/notes/list failed. Did you give the database to the service and Migrated to Brick.App()?",
    );
    const titles = (reply.body as Note[]).map((note) => note.title);
    expect(titles.includes("Groceries") && titles.includes("Call mom")).toBe(
      true,
      "The list does not hold the notes you created. Does create insert into the table?",
    );
  }),
  check("Each note keeps its own id", async (api) => {
    const reply = await api.get("/api/notes/list");
    expect(reply).toHaveStatus(
      200,
      "GET /api/notes/list failed. Did you give the database to the service and Migrated to Brick.App()?",
    );
    const ids = new Set((reply.body as Note[]).map((note) => note.id));
    expect(ids.size >= 2).toBe(
      true,
      "The list should hold at least two notes with different ids.",
    );
  }),
]);
