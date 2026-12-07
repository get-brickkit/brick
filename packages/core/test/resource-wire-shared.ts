// What `resource-wire.test.ts` asks of the app: the inputs the frozen 0.16 answers in `fixtures/wire/resource.json` were recorded with.

export const crudFields = {
  id: { read: true, filter: ["eq"] },
  status: { read: true, create: true, update: true },
  owner: { read: true, create: true },
} as const;

export type Step = [
  method: string,
  path: string,
  user?: string,
  body?: unknown,
];

export const script: Step[] = [
  ["POST", "", "ada", { owner: "ada", status: "paid" }],
  ["POST", "", "bob", { owner: "bob", status: "paid" }],
  ["POST", "", "ada", { owner: "ada", status: "placed" }],
  ["POST", "/1/archive", "ada", {}],
  ["POST", "/2/archive", "ada", {}],
  ["POST", "/99/archive", "ada", {}],
  ["POST", "/1/archive", undefined, {}],
  ["POST", "/3/ship", "ada", {}],
  ["POST", "/1/ship", "ada", {}],
  ["POST", "/1/ship", "ada", {}],
  ["POST", "/2/ship", "ada", {}],
  ["PATCH", "/3", "ada", { data: { status: "paid" } }],
  ["POST", "/total", "ada", {}],
  ["POST", "/count", "ada", {}],
  ["DELETE", "/3", "ada"],
];

export const selectOutbox =
  "select name, source, payload from brick_outbox order by seq";
export const selectAudit =
  "select action, resource, record_id, actor_id from brick_audit order by seq";

/** What a step answered: its status, and for a failure only its code. */
export async function stepAnswer(response: Response) {
  const answer = await response.json().catch(() => undefined);
  return {
    status: response.status,
    body:
      response.status < 400
        ? answer
        : { code: answer?.code === "not-found" ? "NOT_FOUND" : answer?.code },
  };
}

export const routesOf = (app: {
  definition: { routes: readonly { method: string; path: string }[] };
}) =>
  app.definition.routes.map((route) => `${route.method} ${route.path}`).sort();
