import { check, checks, expect } from "@/tutorial/checks";

interface Note {
  id: string;
  title: string;
  body: string;
}
interface Invalid {
  code: string;
  errors: { path: string }[];
}

export default checks([
  check("POST /api/notes/create answers 200", async (api) => {
    const reply = await api.post("/api/notes/create", {
      title: "Groceries",
      body: "Milk",
    });
    expect(reply).toHaveStatus(
      200,
      "POST /api/notes/create does not exist or does not accept the call: is the action named create, and is it public?",
    );
  }),
  check("It returns the note with an id", async (api) => {
    const reply = await api.post("/api/notes/create", {
      title: "Groceries",
      body: "Milk",
    });
    expect(reply).toHaveStatus(200);
    const note = reply.body as Note;
    expect(typeof note.id).toBe(
      "string",
      "The answer has no id. Return { id, title, body }.",
    );
    expect(note).toMatchObject(
      { title: "Groceries", body: "Milk" },
      "The answer should repeat the title and the body.",
    );
  }),
  check("An empty title is refused with 400", async (api) => {
    const reply = await api.post("/api/notes/create", {
      title: "",
      body: "Milk",
    });
    expect(reply).toHaveStatus(
      400,
      "An empty title was accepted. Check the title with Schema.isMinLength(1).",
    );
    const body = reply.body as Invalid;
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.errors[0]?.path).toBe(
      "/title",
      "The error should point at /title.",
    );
  }),
  check("A missing body is refused with 400", async (api) => {
    const reply = await api.post("/api/notes/create", { title: "Groceries" });
    expect(reply).toHaveStatus(
      400,
      "A call without a body was accepted. Is body a required string?",
    );
  }),
]);
