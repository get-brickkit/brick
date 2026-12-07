import { Schema } from "effect";
import {
  LIVE_LIMITS,
  type DashboardSnapshot,
  type DevTelemetryEvent,
} from "../src/dashboard-protocol";

export interface DashboardState extends DashboardSnapshot {
  connected: boolean;
  loaded: boolean;
  /** Whether the app has served its workflow runs since the page loaded; it stops while the app restarts. */
  inspectorSeen: boolean;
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

export const initialState: DashboardState = {
  traces: [],
  jobs: [],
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
};

export function reduce(state: DashboardState, action: Action): DashboardState {
  switch (action.type) {
    case "snapshot":
      return {
        ...state,
        ...action.snapshot,
        loaded: true,
        inspectorSeen: state.inspectorSeen || action.snapshot.inspector,
      };
    case "trace": {
      const index = state.traces.findIndex(
        (trace) => trace.traceId === action.trace.traceId,
      );
      if (index >= 0) {
        const traces = state.traces.slice();
        traces[index] = action.trace;
        return { ...state, traces };
      }
      return {
        ...state,
        traces: [action.trace, ...state.traces].slice(0, LIVE_LIMITS.traces),
      };
    }
    case "job":
      return {
        ...state,
        jobs: [action.trace, ...state.jobs].slice(0, LIVE_LIMITS.jobs),
      };
    case "failure":
      return {
        ...state,
        failures: [action.failure, ...state.failures].slice(
          0,
          LIVE_LIMITS.failures,
        ),
      };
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
    case "peers":
      return { ...state, peers: action.peers };
    case "connection":
      return { ...state, connected: action.connected };
  }
}
