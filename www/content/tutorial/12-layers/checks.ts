import { check, checks, expect } from "@/tutorial/checks";

const note = { title: "Groceries", email: "ada@example.com" };

export default checks([
  check("POST /api/notes/share answers 200", async (api) => {
    expect(await api.post("/api/notes/share", note)).toHaveStatus(
      200,
      "POST /api/notes/share failed. Is MailerLive given to Brick.App() as layer? The console names what is missing. It",
    );
  }),
  check("It answers who the note went to", async (api) => {
    const reply = await api.post("/api/notes/share", note);
    expect(reply.body).toEqual(
      { sharedWith: "ada@example.com" },
      "Return { sharedWith: input.email } after the mail is sent.",
    );
  }),
  check("The mail goes out through the Mailer", async (api) => {
    await api.post("/api/notes/share", note);
    expect(
      api
        .logs()
        .some((line) =>
          line.includes(
            "mail to ada@example.com: A note was shared with you: Groceries",
          ),
        ),
    ).toBe(
      true,
      "No mail in the console. Does share call mailer.send, and does the send of MailerLive log `mail to ${to}: ${text}`?",
    );
  }),
]);
