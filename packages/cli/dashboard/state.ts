import { Schema } from "effect";
import {
  LIVE_LIMITS,
  type DashboardSnapshot,
  type DevTelemetryEvent,
  type FailureSummary,
  type TraceSummary,
} from "../src/dashboard-protocol";

export interface DashboardState extends DashboardSnapshot {
  connected: boolean;
  loaded: boolean;
  /** Whether the workflow inspector has run since the page loaded; it stops while the app restarts. */
  inspectorSeen: boolean;
  /** Whether each peer's live stream is connected, by name; absent until it first answers. */
  peersUp: Record<string, boolean>;
}

/** Why a process that only records events shows its schedules and runs read-only; `null` when it dispatches. */
export const runsElsewhere = (state: DashboardState): string | null =>
  state.architecture?.schema.events?.dispatch === false
    ? "This process only records events: another process runs these schedules and workflows, and only a process that dispatches can change them."
    : null;

/**
 * The state as a Schema, for component props and models. The data was decoded
 * on arrival (`schema.ts`), so this only recognizes it.
 */
export const DashboardStateSchema: Schema.Codec<DashboardState> =
  Schema.declare(
    (value: unknown): value is DashboardState =>
      typeof value === "object" &&
      value !== null &&
      "traces" in value &&
      "mode" in value,
  );

export type Action =
  | { type: "snapshot"; snapshot: DashboardSnapshot }
  | DevTelemetryEvent
  | { type: "connection"; connected: boolean };

/** What a peer's live stream tells the page: only its requests, failures and connection count. */
export type PeerAction =
  | { type: "snapshot"; snapshot: DashboardSnapshot }
  | DevTelemetryEvent
  | { type: "connection"; connected: boolean };

export const initialState: DashboardState = {
  traces: [],
  failures: [],
  reloads: [],
  architecture: null,
  api: null,
  docs: null,
  inspector: false,
  canRestart: false,
  historyDays: 0,
  mode: "dev",
  hiddenViews: [],
  extension: null,
  connected: false,
  loaded: false,
  inspectorSeen: false,
  instance: "local",
  peers: [],
  peersUp: {},
};

const newestTrace = (a: TraceSummary, b: TraceSummary) => b.startMs - a.startMs;
const newestFailure = (a: FailureSummary, b: FailureSummary) => b.at - a.at;

/** Rows of one instance tagged with its name; untagged when it is the only one. */
const tag = <T extends { instance?: string }>(
  rows: readonly T[],
  instance: string | undefined,
): T[] =>
  instance === undefined
    ? [...rows]
    : rows.map((row) => ({ ...row, instance }));

/** How this instance's own rows are tagged: by name only when peers share the view. */
const ownTag = (state: Pick<DashboardState, "instance" | "peers">) =>
  (state.peers?.length ?? 0) > 0 ? (state.instance ?? "local") : undefined;

/** `instance`'s rows replaced by `rows`, every instance's kept newest first. */
function replaceInstance<T extends { instance?: string }>(
  list: readonly T[],
  instance: string | undefined,
  rows: readonly T[],
  order: (a: T, b: T) => number,
): T[] {
  return [
    ...list.filter((row) => row.instance !== instance),
    ...tag(rows, instance),
  ].sort(order);
}

/**
 * `row` updated in place when the list has it, else added in time order. Each
 * instance keeps its own `limit` of rows, so a busy one does not push out the
 * rest.
 */
function upsert<T extends { instance?: string }>(
  list: readonly T[],
  row: T,
  same: (a: T) => boolean,
  order: (a: T, b: T) => number,
  limit: number,
): T[] {
  const next = list.slice();
  const index = next.findIndex(same);
  if (index >= 0) {
    next[index] = row;
    return next;
  }
  const at = next.findIndex((other) => order(row, other) <= 0);
  next.splice(at < 0 ? next.length : at, 0, row);
  let kept = 0;
  return next.filter(
    (other) => other.instance !== row.instance || ++kept <= limit,
  );
}

/** A trace or failure from `instance`'s stream, into the merged lists. */
function addRow(
  state: DashboardState,
  instance: string | undefined,
  event: DevTelemetryEvent,
): DashboardState {
  if (event.type === "trace") {
    const [trace] = tag([event.trace], instance);
    return {
      ...state,
      traces: upsert(
        state.traces,
        trace,
        (other) =>
          other.traceId === trace.traceId && other.instance === instance,
        newestTrace,
        LIVE_LIMITS.traces,
      ),
    };
  }
  if (event.type === "failure") {
    const [failure] = tag([event.failure], instance);
    return {
      ...state,
      failures: upsert(
        state.failures,
        failure,
        (other) => other.id === failure.id && other.instance === instance,
        newestFailure,
        LIVE_LIMITS.failures,
      ),
    };
  }
  return state;
}

/** A peer's live stream, merged into the page's state beside this instance's own. */
export function reducePeer(
  state: DashboardState,
  instance: string,
  action: PeerAction,
): DashboardState {
  switch (action.type) {
    case "snapshot":
      return {
        ...state,
        traces: replaceInstance(
          state.traces,
          instance,
          action.snapshot.traces,
          newestTrace,
        ),
        failures: replaceInstance(
          state.failures,
          instance,
          action.snapshot.failures,
          newestFailure,
        ),
      };
    case "connection":
      return {
        ...state,
        peersUp: { ...state.peersUp, [instance]: action.connected },
      };
    default:
      // Its architecture, docs and reloads are this app's too: only the rows count.
      return addRow(state, instance, action);
  }
}

export function reduce(state: DashboardState, action: Action): DashboardState {
  switch (action.type) {
    case "snapshot": {
      const instance = ownTag(action.snapshot);
      return {
        ...state,
        ...action.snapshot,
        instance: action.snapshot.instance ?? "local",
        peers: action.snapshot.peers ?? [],
        traces: replaceInstance(
          state.traces,
          instance,
          action.snapshot.traces,
          newestTrace,
        ),
        failures: replaceInstance(
          state.failures,
          instance,
          action.snapshot.failures,
          newestFailure,
        ),
        loaded: true,
        inspectorSeen: state.inspectorSeen || action.snapshot.inspector,
      };
    }
    case "trace":
    case "failure":
      return addRow(state, ownTag(state), action);
    case "reload":
      return {
        ...state,
        reloads: [action.reload, ...state.reloads].slice(
          0,
          LIVE_LIMITS.reloads,
        ),
      };
    case "architecture":
      return { ...state, architecture: action.architecture };
    case "api":
      return { ...state, api: action.api };
    case "docs":
      return { ...state, docs: action.docs };
    case "inspector":
      return {
        ...state,
        inspector: action.inspector,
        inspectorSeen: state.inspectorSeen || action.inspector,
      };
    case "connection":
      return { ...state, connected: action.connected };
  }
}
