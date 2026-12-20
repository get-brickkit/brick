import { check, checks, expect } from "@/tutorial/checks";

interface Note {
  id: string;
  title: string;
  body: string;
}
interface Page {
  items: Note[];
}

const create = (
  api: { post(path: string, body: unknown): Promise<{ body: unknown }> },
  title: string,
) =>
  api
    .post("/api/notes/note", { title, body: "text" })
    .then((reply) => reply.body as Note);

export default checks([
  check("POST /api/notes/note creates a note", async (api) => {
    const reply = await api.post("/api/notes/note", {
      title: "Groceries",
      body: "Milk",
    });
    expect(reply).toHaveStatus(
      200,
      "POST /api/notes/note does not exist. Did you call crud(notesService, { name: 'note', ... })?",
    );
    expect(reply.body).toMatchObject({ title: "Groceries", body: "Milk" });
  }),
  check("GET /api/notes/note/:id returns it", async (api) => {
    const note = await create(api, "Find me");
    const reply = await api.get(`/api/notes/note/${note.id}`);
    expect(reply).toHaveStatus(
      200,
      "Can callers read the id? Give id the entry { read: true }.",
    );
    expect((reply.body as Note).title).toBe("Find me");
  }),
  check("POST /api/notes/note/query filters by title", async (api) => {
    await create(api, "Zebra crossing");
    await create(api, "Aardvark");
    const reply = await api.post("/api/notes/note/query", {
      where: { field: "title", op: "contains", value: "Zebra" },
    });
    expect(reply).toHaveStatus(
      200,
      "The filter was refused. Does title list filter: ['contains']?",
    );
    expect((reply.body as Page).items.map((note) => note.title)).toEqual([
      "Zebra crossing",
    ]);
  }),
  check("PATCH /api/notes/note/:id changes the title", async (api) => {
    const note = await create(api, "Draft");
    const reply = await api.request("PATCH", `/api/notes/note/${note.id}`, {
      data: { title: "Final" },
    });
    expect(reply).toHaveStatus(200, "Is title marked update: true?");
    expect((reply.body as Note).title).toBe("Final");
  }),
  check("The hand-written actions are gone", async (api) => {
    const reply = await api.post("/api/notes/create", {
      title: "Old",
      body: "way",
    });
    expect(reply).toHaveStatus(
      404,
      "POST /api/notes/create still exists. Delete the create, list and get actions.",
    );
  }),
]);
