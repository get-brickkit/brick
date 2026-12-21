import { check, checks, expect, type Api } from "@/tutorial/checks";

interface Failure {
  code: string;
  message: string;
  details?: unknown;
}
interface OpenApi {
  paths: Record<string, { post?: { responses?: Record<string, unknown> } }>;
}

const pin = (api: Api, id: string) => api.post("/api/notes/pin", { id });

export default checks([
  check("Three notes can be pinned", async (api) => {
    for (const id of ["a", "b", "c"])
      expect(await pin(api, id)).toHaveStatus(
        200,
        `Pinning ${id} was refused: only the fourth pin should fail. It`,
      );
  }),
  check("The fourth answers 409 TOO_MANY_PINNED", async (api) => {
    const reply = await pin(api, "d");
    expect(reply).toHaveStatus(
      409,
      "The fourth pin should fail with TooManyPinned, declared with httpApiStatus: 409, instead of a throw. It",
    );
    const body = reply.body as Failure;
    expect(body.code).toBe(
      "TOO_MANY_PINNED",
      `The code is ${body.code}. Brick makes it from the tag: name the tag "TooManyPinned".`,
    );
    expect(body.message).toBe(
      "Unpin a note first",
      'Fail with the message "Unpin a note first".',
    );
  }),
  check("The details carry the limit", async (api) => {
    const reply = await pin(api, "e");
    expect((reply.body as Failure).details).toEqual(
      { limit: 3 },
      "The answer has no details { limit: 3 }. Give TooManyPinned a limit field, and pass limit when you fail with it.",
    );
  }),
  check("The OpenAPI document lists the error", async (api) => {
    const spec = (await api.get("/openapi.json")).body as OpenApi;
    const responses = spec.paths["/api/notes/pin"]?.post?.responses ?? {};
    expect("409" in responses).toBe(
      true,
      "POST /api/notes/pin has no 409 answer in /openapi.json. Add TooManyPinned to the action's errors.",
    );
  }),
]);
