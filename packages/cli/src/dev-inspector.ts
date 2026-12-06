import { randomBytes } from "node:crypto";
import type { BrickApp, ScheduleControl } from "@brickkit/effect";
import { Effect } from "effect";
import { attempt, detach } from "./lifecycle";
import {
  INSPECTOR_READ_ONLY_HEADER,
  INSPECTOR_TOKEN_HEADER,
  ROUTES,
  WORKFLOW_STATUSES,
} from "./dashboard-protocol";

/** The runs of the app's workflow engine, as the app reports them. */
type WorkflowRuns = NonNullable<Awaited<ReturnType<BrickApp["workflowRuns"]>>>;
type RunStatus = NonNullable<Parameters<WorkflowRuns["list"]>[0]>["status"];

const READ_ONLY =
  "This sign-in can look but not change anything. To run a schedule, sign in as a user: dashboard.auth.authorize must return { user }.";

const ELSEWHERE =
  "This process only records events (events.dispatch is false): another process runs these schedules, and only a process that dispatches can change them.";

export interface Inspector {
  readonly port: number;
  /** Whether it serves the workflow runs; it may serve only the schedules. */
  readonly workflows: boolean;
  /** Every request must carry it in `INSPECTOR_TOKEN_HEADER`. */
  readonly token: string;
  stop(): void;
}

/**
 * The app's schedules, for the dashboard's Schedules view: `GET` lists them,
 * `POST <path>/<name>` runs one now.
 */
async function schedulesRoute(
  schedules: ScheduleControl,
  names: ReadonlySet<string>,
  request: Request,
  pathname: string,
  refusal: string | undefined,
): Promise<Response> {
  let name: string;
  try {
    name = decodeURIComponent(pathname.slice(ROUTES.schedules.path.length + 1));
  } catch (error) {
    return new Response((error as Error).message, { status: 400 });
  }
  if (request.method === "GET" && !name)
    return Response.json(await schedules.list());
  if (request.method !== "POST" || !name)
    return new Response("Not found", { status: 404 });
  if (!names.has(name))
    return new Response(`No schedule named '${name}'`, { status: 404 });
  if (refusal) return new Response(refusal, { status: 403 });
  try {
    return Response.json({ started: await schedules.trigger(name) });
  } catch (error) {
    return new Response((error as Error).message, { status: 500 });
  }
}

/**
 * The runs of the app's workflow engine, for the dashboard's Workflows view:
 * `GET <path>/runs` lists them (`workflow`, `status`, `cursor` and `limit`
 * narrow the list), `GET <path>/runs/<id>` shows one. Nothing here changes a run.
 */
async function workflowsRoute(
  runs: WorkflowRuns,
  request: Request,
  url: URL,
): Promise<Response> {
  const rest = url.pathname.slice(ROUTES.workflows.path.length);
  if (request.method !== "GET" || !rest.startsWith("/runs"))
    return new Response("Not found", { status: 404 });
  try {
    if (rest === "/runs") {
      const { searchParams } = url;
      const status = (searchParams.get("status") || undefined) as RunStatus;
      if (status && !WORKFLOW_STATUSES.includes(status as never))
        return new Response(
          `status must be one of: ${WORKFLOW_STATUSES.join(", ")}.`,
          { status: 400 },
        );
      const limit = searchParams.get("limit");
      if (limit !== null && !/^[1-9]\d*$/.test(limit))
        return new Response("limit must be a positive integer.", {
          status: 400,
        });
      return Response.json(
        await runs.list({
          workflow: searchParams.get("workflow") || undefined,
          status,
          cursor: searchParams.get("cursor") || undefined,
          limit: limit === null ? undefined : Number(limit),
        }),
      );
    }
    if (!rest.startsWith("/runs/"))
      return new Response("Not found", { status: 404 });
    const id = decodeURIComponent(rest.slice("/runs/".length));
    const found = await runs.get(id);
    return found === undefined
      ? new Response(`No workflow run '${id}'`, { status: 404 })
      : Response.json(found);
  } catch (error) {
    return new Response((error as Error).message, {
      status: error instanceof URIError ? 400 : 500,
    });
  }
}

/**
 * Serve the app's workflow runs and schedules on a loopback port of its own.
 * The dashboard proxies them at `/api/workflows` and `/api/schedules`; it is
 * the only caller that knows the token. A schedule can be run from here, so
 * nothing else may reach it. Runs are shown for `@brickkit/effect` apps, from
 * their workflow engine's state.
 *
 * @param app - The loaded app, running in this process.
 * @returns The inspector, or `undefined` when the app has no workflow engine and no schedules.
 */
export async function startInspector(
  app: BrickApp,
): Promise<Inspector | undefined> {
  return (await detach(inspector(app))).value;
}

/** `startInspector`, serving until the scope closes. */
export const inspector = (app: BrickApp) =>
  Effect.gen(function* () {
    const prepared = yield* attempt(() => prepareInspector(app));
    if (!prepared) return undefined;
    const { dispatching, schedules, runs, names } = prepared;
    const token = randomBytes(16).toString("hex");
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (request) => {
            if (request.headers.get(INSPECTOR_TOKEN_HEADER) !== token)
              return new Response("Forbidden", { status: 403 });
            const url = new URL(request.url);
            // A process that does not dispatch must not act on another's work, whoever asks.
            const refusal = !dispatching
              ? ELSEWHERE
              : request.headers.has(INSPECTOR_READ_ONLY_HEADER)
                ? READ_ONLY
                : undefined;
            if (schedules && url.pathname.startsWith(ROUTES.schedules.path))
              return schedulesRoute(
                schedules,
                names,
                request,
                url.pathname,
                refusal,
              );
            if (runs && url.pathname.startsWith(ROUTES.workflows.path))
              return workflowsRoute(runs, request, url);
            return new Response("Not found", { status: 404 });
          },
        }),
      ),
      (server) => Effect.sync(() => void server.stop(true)),
    );
    const started: Inspector = {
      port: server.port!,
      workflows: Boolean(runs),
      token,
      stop: () => void server.stop(true),
    };
    return started;
  });

async function prepareInspector(app: BrickApp) {
  const runs = await app.workflowRuns();
  const schedules = app.events?.schedules;
  if (!runs && !schedules) return undefined;
  const names = new Set(
    schedules
      ? app.events!.describe().schedules?.map((schedule) => schedule.name)
      : [],
  );
  const dispatching = app.events?.describe().dispatch !== false;
  return { dispatching, schedules, runs, names };
}
