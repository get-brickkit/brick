import { check, checks, expect, type Api } from "@/tutorial/checks";

interface Entry {
  message: string;
}

const alice = { authorization: "Bearer alice-token" };

/** Events reach their listener after the request is done, so the feed fills in a moment later. */
async function feedHas(api: Api, message: string): Promise<boolean> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const reply = await api.get("/api/notes/feed", alice);
    if ((reply.body as Entry[]).some((entry) => entry.message === message))
      return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

// Once the listener has failed to run, waiting again for the next note proves nothing.
let silent = false;

export default checks([
  check("Creating a note still works", async (api) => {
    const reply = await api.post(
      "/api/notes/note",
      { title: "Groceries", body: "Milk" },
      alice,
    );
    expect(reply).toHaveStatus(
      200,
      "Creating a note failed. Is the outbox table in the database, and is created declared on the service?",
    );
  }),
  check("The listener runs for the new note", async (api) => {
    const heard = await feedHas(api, "Note created: Groceries");
    silent = !heard;
    expect(heard).toBe(
      true,
      'GET /api/notes/feed never showed "Note created: Groceries". Does src/app.ts import "./jobs", which declares the listener?',
    );
  }),
  check("Each note gets its own entry", async (api) => {
    await api.post(
      "/api/notes/note",
      { title: "Call mom", body: "Sunday" },
      alice,
    );
    expect(!silent && (await feedHas(api, "Note created: Call mom"))).toBe(
      true,
      "The second note did not reach the listener.",
    );
    const reply = await api.get("/api/notes/feed", alice);
    expect((reply.body as Entry[]).length).toBe(
      2,
      "Each note should record exactly one entry.",
    );
  }),
]);
