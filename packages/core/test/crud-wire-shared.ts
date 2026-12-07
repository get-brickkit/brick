// What `crud-wire.test.ts` asks of the app: the inputs the frozen 0.16 answers in `fixtures/wire/crud.json` were recorded with.

export const fields = {
  id: { read: true, filter: ["eq", "in", "gt"], sort: true },
  name: {
    read: true,
    create: true,
    update: true,
    filter: ["eq", "contains", "isNull"],
    sort: true,
  },
  note: { read: true, create: true, update: true, filter: ["isNull"] },
  rank: { read: true, create: true, filter: ["between"], sort: true },
} as const;

export type Step = [method: string, path: string, body?: unknown];

export const script: Step[] = [
  ["POST", "", { name: "alpha", note: "n", rank: 3 }],
  ["POST", "", { name: "beta", rank: 1 }],
  ["POST", "/bulk-create", { items: [{ name: "gamma" }, { name: "delta" }] }],
  ["GET", "/1"],
  ["GET", "/1?select=name&select=rank"],
  ["PATCH", "/2", { data: { name: "beta2", note: "x" } }],
  ["POST", "/query", {}],
  ["POST", "/query", { limit: 2, offset: 1, includeTotal: true }],
  ["POST", "/query", { orderBy: [{ field: "rank", direction: "desc" }] }],
  [
    "POST",
    "/query",
    { select: ["id"], where: { field: "id", op: "gt", value: 2 } },
  ],
  ["POST", "/query", { limit: 2, cursor: null }],
  [
    "POST",
    "/query",
    {
      where: {
        or: [
          { field: "name", op: "contains", value: "a" },
          { field: "rank", op: "between", value: [1, 2] },
        ],
      },
    },
  ],
  ["POST", "/find-one", { where: { field: "note", op: "isNull" } }],
  ["POST", "/find-one", { where: { field: "name", op: "eq", value: "none" } }],
  ["POST", "/count", { where: { field: "id", op: "in", value: [1, 2, 9] } }],
  ["POST", "/exists", {}],
  ["DELETE", "/4"],
  ["POST", "/bulk-delete", { ids: [3] }],
  ["POST", "/query", {}],
  // Failures answer with the same status and code.
  ["POST", "", { name: "alpha" }],
  ["POST", "", { name: "x", hidden: 1 }],
  ["POST", "", { name: 5 }],
  ["GET", "/99"],
  ["DELETE", "/99"],
  ["PATCH", "/1", { data: {} }],
  ["PATCH", "/1", { data: { id: 5 } }],
  ["POST", "/query", { limit: 0 }],
  ["POST", "/query", { select: ["nope"] }],
  ["POST", "/query", { where: { field: "note", op: "eq", value: "x" } }],
  ["POST", "/query", { cursor: "garbage" }],
  ["POST", "/bulk-delete", { ids: [] }],
  ["POST", "/bulk-delete", { ids: [1, 99] }],
  ["PUT", "/1", {}],
  ["GET", ""],
];

export const selectSteps: Step[] = [
  ["POST", "", { name: "alpha", rank: 3 }],
  ["GET", "/1"],
  ["GET", "/1?select=name"],
  ["GET", "/1?include=tag"],
  ["GET", "/1?select=name&include=tag"],
  ["POST", "/query", { select: ["id", "note"], include: ["tag"] }],
  ["POST", "/find-one", { select: ["rank"] }],
  ["PATCH", "/1", { data: { name: "beta" } }],
];

/** What a script step answered: its status, and for a failure the code and details (the messages are each version's own). */
export async function scriptAnswer(response: Response) {
  const answer = await response.json().catch(() => undefined);
  return {
    status: response.status,
    body:
      response.status < 400
        ? answer
        : {
            // Core's router answers an unmatched route with its own code.
            code: answer?.code === "not-found" ? "NOT_FOUND" : answer?.code,
            ...(answer?.details ? { details: answer.details } : {}),
          },
  };
}

/** What a read step answered: status and body. */
export async function readAnswer(response: Response) {
  return { status: response.status, body: await response.json() };
}

type Classes = {
  ActionExecutionError: new (
    code: string,
    message: string,
    status?: number,
    details?: unknown,
    options?: ErrorOptions,
  ) => Error;
  ValidationError: new (
    message: string,
    errors?: { path: string; message: string; type?: number }[],
    status?: number,
  ) => Error;
};

/** A hook that throws or fails on the second item. Core prefixes only an ActionExecutionError; anything else passes through. */
export const hookErrors = ({
  ActionExecutionError,
  ValidationError,
}: Classes): Record<string, () => unknown> => ({
  core: () => new ActionExecutionError("FORBIDDEN", "nope", 403),
  "core-502": () => new ActionExecutionError("UPSTREAM", "down", 502, { a: 1 }),
  validation: () =>
    new ValidationError("Bad input", [{ path: "/a", message: "required" }]),
  "core-500-cause": () =>
    new ActionExecutionError(
      "INTERNAL_SERVER_ERROR",
      "db failed",
      500,
      undefined,
      { cause: new Error("ROOT CAUSE") },
    ),
  plain: () => new Error("private"),
});

export const bulkBody = { items: [{ name: "ok" }, { name: "bad" }] };

/** What a bulk create answered and logged: the status, the answer without its request id, and the log's line count and whether it names the root cause. */
export const bulkAnswer = async (
  response: Response,
  log: { mock: { calls: unknown[][] } },
  inspect: (value: unknown) => string,
) => {
  const { requestId: _, ...answer } = (await response.json()) as any;
  const logged = log.mock.calls
    .map((args) => args.map((arg) => inspect(arg)).join(" "))
    .join("\n");
  return {
    status: response.status,
    answer,
    lines: log.mock.calls.length,
    rootCause: logged.includes("ROOT CAUSE"),
  };
};

/** The same, for a hook that runs another action: the lines are what that action logged, one message each. */
export const actionAnswer = async (
  response: Response,
  log: { mock: { calls: unknown[][] } },
) => {
  const { requestId: _, ...answer } = (await response.json()) as any;
  return {
    status: response.status,
    answer,
    lines: log.mock.calls.map((args) => args[1]),
  };
};
