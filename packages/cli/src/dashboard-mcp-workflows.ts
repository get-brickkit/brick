import {
  compactJson,
  cut,
  DEFAULT_LIST_LIMIT,
  integer,
  iso,
  MAX_LIST_LIMIT,
  READ_ONLY,
  text,
  TIME_HELP,
  time,
  type Args,
  type BuiltInTool,
  type McpSources,
} from "./dashboard-mcp-args";
import {
  describeSchedule,
  INSPECTOR_READ_ONLY_HEADER,
  INSPECTOR_TOKEN_HEADER,
  ROUTES,
  WORKFLOW_STATUSES,
  workflowRunsUrl,
  workflowRunUrl,
} from "./dashboard-protocol";

/*
 * The workflow runs and schedules the dashboard's Workflows and Schedules views
 * show, read from the JSON the dashboard proxies. Every call is a GET marked
 * read-only, so only the reads below can be asked for.
 */

const INSPECTOR_TIMEOUT_MS = 10_000;
const RUNS_PER_PAGE = 100;
/** A run list reads at most this many pages of runs to fill its limit. */
const MAX_RUN_PAGES = 10;
const LAST_SCHEDULE_RUNS = 5;
const MAX_ERROR_CHARS = 500;
const MAX_ID_CHARS = 200;
/** A `get_run` answer is cut to about this many characters of JSON. */
export const MAX_RUN_CHARS = 50_000;
/** From mildest to harshest: the first that fits the cap is the answer. */
const RUN_LEVELS_MILDEST_FIRST = [
  { value: 2000, activities: 200 },
  { value: 500, activities: 100 },
  { value: 100, activities: 50 },
  { value: 0, activities: 20 },
] as const;

interface InspectorTarget {
  port: number;
  token: string;
}

async function askInspector(
  target: InspectorTarget,
  path: string,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${target.port}${path}`, {
    headers: {
      [INSPECTOR_TOKEN_HEADER]: target.token,
      // Nothing here changes anything, and the inspector says so to anyone who would try.
      [INSPECTOR_READ_ONLY_HEADER]: "1",
    },
    signal: AbortSignal.timeout(INSPECTOR_TIMEOUT_MS),
  });
}

/** What a workflow runs route answered: its JSON, or why it did not. */
async function readRuns(target: InspectorTarget, path: string): Promise<any> {
  const response = await askInspector(target, path);
  if (!response.ok)
    throw new Error(
      (await response.text().catch(() => "")) ||
        `The workflow runs answered ${response.status}.`,
    );
  return response.json();
}

const when = (ms: number | undefined) =>
  ms === undefined ? undefined : iso(ms);

const durationMs = (from: number | undefined, to: number | undefined) =>
  from === undefined || to === undefined ? undefined : to - from;

function runRow(run: any) {
  return {
    runId: run.id,
    workflow: run.workflow,
    status: run.status,
    startedAt: when(run.startedAt),
    completedAt: when(run.completedAt),
    durationMs: durationMs(run.startedAt, run.completedAt),
    error: run.error?.message ? cut(String(run.error.message), 300) : undefined,
  };
}

async function listRuns(target: InspectorTarget, args: Args) {
  const status = text(args, "status");
  if (status && !WORKFLOW_STATUSES.includes(status as never))
    throw new Error(`status must be one of: ${WORKFLOW_STATUSES.join(", ")}.`);
  const workflow = text(args, "workflow");
  const now = Date.now();
  const from = time(args.from, "from", now);
  const to = time(args.to, "to", now) ?? now;
  if (from !== undefined && from > to)
    throw new Error("from must not be after to.");
  const limit = integer(args, "limit", 1, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT)!;
  const found: any[] = [];
  let cursor: string | undefined;
  let more = false;
  let scanned = 0;
  // Newest first: stop at a run older than the window, or when there is enough.
  for (let page = 0; page < MAX_RUN_PAGES && found.length <= limit; page++) {
    const answer = await readRuns(
      target,
      workflowRunsUrl({
        workflow,
        status: status as never,
        cursor,
        limit: RUNS_PER_PAGE,
      }),
    );
    let passedWindow = false;
    scanned += (answer.runs as any[]).length;
    for (const run of answer.runs as any[]) {
      if (from !== undefined && run.startedAt < from) {
        passedWindow = true;
        break;
      }
      if (run.startedAt > to) continue;
      found.push(run);
    }
    cursor = answer.cursor ?? undefined;
    more = Boolean(cursor) && !passedWindow;
    if (!more) break;
  }
  // The page budget ran out with runs left to read and too few found.
  const cutShort = more && found.length <= limit;
  return compactJson({
    runs: found.slice(0, limit).map(runRow),
    ...(found.length > limit ? { hasMore: true } : {}),
    ...(cutShort
      ? {
          truncated: true,
          note: `Only the newest ${scanned} runs were looked through, and older ones may match. Narrow it with from, status or workflow.`,
        }
      : {}),
  });
}

interface Level {
  value: number;
  activities: number;
}

/** A value as it is, or a preview of its JSON when that is longer than `limit`. */
function bounded(value: unknown, limit: number): unknown {
  if (value === undefined) return undefined;
  const json = JSON.stringify(value) ?? "";
  if (json.length <= limit) return value;
  return limit === 0
    ? { left: "out", chars: json.length }
    : { preview: cut(json, limit), chars: json.length };
}

function runAnswer(run: any, level: Level) {
  const activities: any[] = run.activities;
  const shown = activities.slice(0, level.activities);
  const cutDown = level !== RUN_LEVELS_MILDEST_FIRST[0];
  return {
    runId: run.id,
    workflow: run.workflow,
    status: run.status,
    startedAt: when(run.startedAt),
    completedAt: when(run.completedAt),
    durationMs: durationMs(run.startedAt, run.completedAt),
    payload: bounded(run.payload, level.value),
    result: bounded(run.result, level.value),
    error: run.error && {
      name: run.error.name,
      message: cut(String(run.error.message ?? ""), MAX_ERROR_CHARS),
      stack: cut(run.error.stack, level.value),
    },
    activities: shown.map((item) => ({
      name: item.name,
      attempt: item.attempt,
      status: item.status,
      startedAt: when(item.startedAt),
      completedAt: when(item.completedAt),
      durationMs: durationMs(item.startedAt, item.completedAt),
      result: bounded(item.result, level.value),
      error: bounded(item.error, level.value),
    })),
    deferreds: (run.deferreds as any[]).map((item) => ({
      name: item.name,
      status: item.status,
      result: bounded(item.result, level.value),
      error: bounded(item.error, level.value),
    })),
    clocks: (run.clocks as any[]).map((item) => ({
      name: item.name,
      wakeAt: when(item.wakeAt),
    })),
    note:
      shown.length < activities.length || cutDown
        ? `Cut to fit about ${MAX_RUN_CHARS / 1000} KB.${shown.length < activities.length ? ` ${activities.length - shown.length} activity attempts are left out.` : ""}${cutDown ? " Long payloads, results and errors are shortened or left out." : ""}`
        : undefined,
  };
}

async function getRun(target: InspectorTarget, args: Args) {
  const runId = text(args, "run_id");
  if (!runId) throw new Error("run_id is required.");
  const run = await readRuns(target, workflowRunUrl(runId));
  for (const level of RUN_LEVELS_MILDEST_FIRST) {
    const answer = compactJson(runAnswer(run, level));
    if (answer.length <= MAX_RUN_CHARS) return answer;
  }
  // Even the harshest cut is too big: the run's own facts, and how much there is.
  return compactJson({
    runId: cut(String(run.id), MAX_ID_CHARS),
    workflow: cut(String(run.workflow), MAX_ID_CHARS),
    status: run.status,
    startedAt: when(run.startedAt),
    completedAt: when(run.completedAt),
    activities: run.activities.length,
    deferreds: run.deferreds.length,
    clocks: run.clocks.length,
    note: `This run is too large to send even cut down, so its details are left out: ${run.activities.length} activity attempts, ${run.deferreds.length} deferreds. Open it in the dashboard's Workflows view.`,
  });
}

async function listSchedules(target: InspectorTarget) {
  const response = await askInspector(target, ROUTES.schedules.path);
  if (!response.ok)
    throw new Error(`The schedules answered ${response.status}.`);
  const schedules = (await response.json()) as any[];
  return compactJson({
    schedules: schedules.map((schedule) => ({
      name: schedule.name,
      kind: schedule.kind,
      schedule: describeSchedule(schedule),
      enabled: schedule.enabled,
      running: schedule.running,
      nextRunAt: schedule.nextRunAt,
      attempts: schedule.attempts,
      lastSuccessAt: schedule.lastSuccessAt,
      lastRuns: (schedule.runs ?? [])
        .slice(0, LAST_SCHEDULE_RUNS)
        .map((run: any) => ({
          slot: run.slot,
          trigger: run.trigger,
          attempt: run.attempt,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          outcome: run.outcome,
          error: cut(run.error, MAX_ERROR_CHARS),
        })),
    })),
  });
}

/** The Schedules and Workflows views, while the dashboard serves them. */
export function workflowTools(sources: McpSources): BuiltInTool[] {
  const { store } = sources;
  const served = () =>
    sources.inspector ? store.inspectorTarget() : undefined;
  const hasSchedules = () =>
    Boolean(served() && store.architecture()?.schema.events?.schedules?.length);
  const hasWorkflows = () => Boolean(served() && store.servesWorkflows());
  const target = () => {
    const found = served();
    if (!found)
      throw new Error("The workflow runs and schedules are not being served.");
    return found;
  };
  return [
    {
      definition: {
        name: "list_schedules",
        description:
          "The app's schedules, as the Schedules view shows them: each one's name, kind (handler or workflow), cron or interval, whether it is enabled and running, when it is next due, when it last succeeded, and its last five runs with their outcome (succeeded, failed or skipped) and error. Look here when something that should run on a timer did not.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        annotations: READ_ONLY,
      },
      available: hasSchedules,
      run: () => listSchedules(target()),
    },
    {
      definition: {
        name: "list_runs",
        description: `Workflow runs of an @brickkit/effect app, newest first, as the Workflows view lists them: run id, workflow, status, when it started and finished, how long it took, and its error. Filter by status (running, completed or failed), workflow name and time window. Start with status "failed", then open one with get_run. It reads up to ${MAX_RUN_PAGES * RUNS_PER_PAGE} runs to fill the limit.`,
        inputSchema: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: [...WORKFLOW_STATUSES],
              description: "Only runs in this state.",
            },
            workflow: {
              type: "string",
              description:
                "Only runs of this workflow, by the name list_runs shows.",
            },
            from: {
              type: "string",
              description: `Only runs started after this. ${TIME_HELP}`,
            },
            to: {
              type: "string",
              description: `Only runs started before this. ${TIME_HELP} Default: now.`,
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: MAX_LIST_LIMIT,
              description: `Default ${DEFAULT_LIST_LIMIT}.`,
            },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY,
      },
      available: hasWorkflows,
      run: (args) => listRuns(target(), args),
    },
    {
      definition: {
        name: "get_run",
        description: `One workflow run in full, by run id: its payload, result and error, each activity attempt with its status, timing, result and error, the deferreds that were completed, and the clocks with their wake time. Long values are shortened and the answer is cut to about ${MAX_RUN_CHARS / 1000} KB, and says what was left out.`,
        inputSchema: {
          type: "object",
          properties: {
            run_id: { type: "string", description: "From list_runs." },
          },
          required: ["run_id"],
          additionalProperties: false,
        },
        annotations: READ_ONLY,
      },
      available: hasWorkflows,
      run: (args) => getRun(target(), args),
    },
  ];
}

export const WORKFLOW_TOOL_NAMES = [
  "list_schedules",
  "list_runs",
  "get_run",
] as const;
