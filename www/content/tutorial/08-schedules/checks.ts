import { check, checks, expect, type Api } from "@/tutorial/checks";

interface Page {
  items: { title: string }[];
}

const alice = { authorization: "Bearer alice-token" };
const titles = async (api: Api) =>
  ((await api.post("/api/notes/note/query", {}, alice)).body as Page).items.map(
    (note) => note.title,
  );

export default checks([
  check("A new note is listed", async (api) => {
    const reply = await api.post(
      "/api/notes/note",
      { title: "Short lived", body: "Soon gone" },
      alice,
    );
    expect(reply).toHaveStatus(200);
    expect(await titles(api)).toEqual(
      ["Short lived"],
      "The note should be there right after it is created.",
    );
  }),
  check("The schedule deletes it a few seconds later", async (api) => {
    for (let attempt = 0; attempt < 24; attempt++) {
      if ((await titles(api)).length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect((await titles(api)).length).toBe(
      0,
      "The note was never deleted. Does src/jobs.ts declare it with schedule(notesService, ...), and is schedules in the database's tables?",
    );
  }),
]);
