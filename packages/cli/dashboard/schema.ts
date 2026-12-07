/*
 * The dashboard protocol (`../src/dashboard-protocol.ts`) as Effect Schemas.
 * The page decodes everything the server sends with these, so a response of
 * the wrong shape fails where it arrives. Each schema is checked against the
 * protocol's interface in both directions at the bottom of the file, so the
 * server's types and the page's decoders cannot drift apart.
 */
import { Schema } from "effect";
import type * as Protocol from "../src/dashboard-protocol";
import type { ArchitectureSchema } from "../src/dashboard-protocol";
import { VIEW_NAMES } from "../src/dashboard-protocol";

const optional = Schema.optionalKey;

// ---------------------------------------------------------------------------
// Spans and requests

/** An OpenTelemetry attribute value: `unknown` in `@opentelemetry/api` 1.10, so the page cannot narrow it. */
export const AttributeValue = Schema.Unknown;

export const Attributes = Schema.Record(
  Schema.String,
  Schema.UndefinedOr(AttributeValue),
);

export const SpanEventRecord = Schema.Struct({
  name: Schema.String,
  timeMs: Schema.Number,
  attributes: Attributes,
});

export const SpanOutcome = Schema.Literals([
  "running",
  "ok",
  "error",
  "interrupted",
]);

export const TraceSpan = Schema.Struct({
  spanId: Schema.String,
  parentSpanId: optional(Schema.String),
  name: Schema.String,
  startMs: Schema.Number,
  endMs: optional(Schema.Number),
  status: SpanOutcome,
  statusMessage: optional(Schema.String),
  attributes: Attributes,
  events: Schema.Array(SpanEventRecord),
});

export const TraceSummary = Schema.Struct({
  traceId: Schema.String,
  name: Schema.String,
  method: optional(Schema.String),
  route: optional(Schema.String),
  path: optional(Schema.String),
  httpStatus: optional(Schema.Number),
  generation: Schema.Number,
  startMs: Schema.Number,
  endMs: optional(Schema.Number),
  durationMs: optional(Schema.Number),
  status: SpanOutcome,
  truncated: Schema.Boolean,
  service: optional(Schema.String),
  action: optional(Schema.String),
  message: optional(Schema.String),
  spans: Schema.Array(TraceSpan),
  instance: optional(Schema.String),
});

export const FailureSummary = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  phase: Schema.Literals([
    "request",
    "startup",
    "uncaught",
    "unhandled-rejection",
  ]),
  code: Schema.String,
  message: Schema.String,
  status: optional(Schema.Number),
  stack: optional(Schema.String),
  traceId: optional(Schema.String),
  route: optional(Schema.String),
  service: optional(Schema.String),
  action: optional(Schema.String),
  generation: Schema.Number,
});

export const ReloadSummary = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  kind: Schema.Literals(["started", "restarting", "exited", "contract-ready"]),
  generation: Schema.Number,
  detail: optional(Schema.String),
});

// ---------------------------------------------------------------------------
// The app's architecture, API documents, docs and extension

/**
 * The architecture is the app's own schema (`ArchitectureSchema`, a
 * large and open-ended tree). The page checks its envelope and reads the rest
 * through that type.
 */
export const Architecture = Schema.declare(
  (value: unknown): value is ArchitectureSchema =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as { version?: unknown }).version === "string" &&
    Array.isArray((value as { services?: unknown }).services),
);

export const ArchitectureSnapshot = Schema.Struct({
  generation: Schema.Number,
  schema: Architecture,
});

export const ApiSnapshot = Schema.Struct({
  revision: Schema.Number,
  appUrl: optional(Schema.String),
  titles: Schema.Array(Schema.String),
});

export const DocsSnapshot = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    revision: Schema.Number,
    title: Schema.String,
    components: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("missing"),
    packages: Schema.Array(Schema.String),
    message: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("error"), message: Schema.String }),
]);

export const ExtensionBuild = Schema.Struct({
  revision: Schema.Number,
  error: optional(Schema.String),
});

export const ViewName = Schema.Literals(VIEW_NAMES);

// ---------------------------------------------------------------------------
// Live data

export const PeerSyncStatus = Schema.Struct({
  name: Schema.String,
  syncedMs: optional(Schema.Number),
  error: optional(Schema.String),
  failingSinceMs: optional(Schema.Number),
});

export const DashboardSnapshot = Schema.Struct({
  traces: Schema.Array(TraceSummary),
  jobs: Schema.Array(TraceSummary),
  failures: Schema.Array(FailureSummary),
  reloads: Schema.Array(ReloadSummary),
  architecture: Schema.NullOr(ArchitectureSnapshot),
  api: Schema.NullOr(ApiSnapshot),
  docs: Schema.NullOr(DocsSnapshot),
  inspector: Schema.Boolean,
  canRestart: Schema.Boolean,
  historyDays: Schema.Number,
  mode: Schema.Literals(["dev", "production"]),
  hiddenViews: Schema.Array(ViewName),
  extension: Schema.NullOr(ExtensionBuild),
  peers: optional(Schema.Array(PeerSyncStatus)),
});

/** The telemetry events of `/api/events`, each sent under its `type`. */
export const DevTelemetryEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("trace"), trace: TraceSummary }),
  Schema.Struct({ type: Schema.Literal("job"), trace: TraceSummary }),
  Schema.Struct({ type: Schema.Literal("failure"), failure: FailureSummary }),
  Schema.Struct({ type: Schema.Literal("reload"), reload: ReloadSummary }),
  Schema.Struct({
    type: Schema.Literal("architecture"),
    architecture: ArchitectureSnapshot,
  }),
  Schema.Struct({ type: Schema.Literal("api"), api: ApiSnapshot }),
  Schema.Struct({
    type: Schema.Literal("docs"),
    docs: Schema.NullOr(DocsSnapshot),
  }),
  Schema.Struct({
    type: Schema.Literal("inspector"),
    inspector: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("peers"),
    peers: Schema.Array(PeerSyncStatus),
  }),
]);

// ---------------------------------------------------------------------------
// Stored history

const { spans: _spans, ...historyTraceFields } = TraceSummary.fields;
export const HistoryTrace = Schema.Struct({
  ...historyTraceFields,
  endpoint: Schema.String,
});

export const VolumeBucket = Schema.Struct({
  start: Schema.Number,
  ok: Schema.Number,
  client: Schema.Number,
  server: Schema.Number,
});

export const HistorySummary = Schema.Struct({
  total: Schema.Number,
  clientErrors: Schema.Number,
  serverErrors: Schema.Number,
  medianMs: Schema.Number,
  p95Ms: Schema.Number,
});

export const FacetValue = Schema.Struct({
  value: Schema.String,
  count: Schema.Number,
});

export const HistoryFacets = Schema.Struct({
  outcome: Schema.Array(FacetValue),
  method: Schema.Array(FacetValue),
  service: Schema.Array(FacetValue),
  endpoint: Schema.Array(FacetValue),
  instance: optional(Schema.Array(FacetValue)),
});

export const HistoryTraces = Schema.Struct({
  total: Schema.Number,
  traces: Schema.Array(HistoryTrace),
});

export const HistoryInfo = Schema.Struct({
  days: Schema.Number,
  count: Schema.Number,
  oldestMs: optional(Schema.Number),
});

// ---------------------------------------------------------------------------
// Docs

type DocsNodeType =
  | {
      readonly type: "page";
      readonly name: string;
      readonly url: string;
      readonly description?: string;
    }
  | {
      readonly type: "folder";
      readonly name: string;
      readonly index?: { readonly name: string; readonly url: string };
      readonly children: ReadonlyArray<DocsNodeType>;
      readonly defaultOpen?: boolean;
    }
  | { readonly type: "separator"; readonly name?: string };

export const DocsNode: Schema.Codec<DocsNodeType> = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("page"),
    name: Schema.String,
    url: Schema.String,
    description: optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("folder"),
    name: Schema.String,
    index: optional(Schema.Struct({ name: Schema.String, url: Schema.String })),
    children: Schema.Array(Schema.suspend(() => DocsNode)),
    defaultOpen: optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("separator"),
    name: optional(Schema.String),
  }),
]);

export const DocsTree = Schema.Struct({
  name: Schema.String,
  children: Schema.Array(DocsNode),
});

export const DocsHeading = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  depth: Schema.Number,
});

export const DocsInfo = Schema.Struct({
  tree: DocsTree,
  components: Schema.Boolean,
  revision: Schema.Number,
});

export const DocsSearchHit = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["page", "heading", "text"]),
  content: Schema.String,
  url: Schema.String,
});

// ---------------------------------------------------------------------------
// The protocol's own types

type DeepMutable<T> =
  T extends ReadonlyArray<infer U>
    ? DeepMutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * A schema typed as the protocol's interface `P`. The server's interfaces use
 * mutable arrays and Schema's are readonly, so the check is that the two agree
 * once readonly is removed: a field added to one side and not the other fails
 * to compile here.
 */
const typed =
  <P>() =>
  <S extends Schema.Constraint>(
    schema: S &
      (Same<DeepMutable<S["Type"]>, P> extends true ? unknown : never),
  ): Schema.Codec<P> =>
    schema as unknown as Schema.Codec<P>;

export const TraceSummaryCodec = typed<Protocol.TraceSummary>()(TraceSummary);
export const FailureSummaryCodec =
  typed<Protocol.FailureSummary>()(FailureSummary);
export const ReloadSummaryCodec =
  typed<Protocol.ReloadSummary>()(ReloadSummary);
export const ApiSnapshotCodec = typed<Protocol.ApiSnapshot>()(ApiSnapshot);
export const ExtensionBuildCodec =
  typed<Protocol.ExtensionBuild>()(ExtensionBuild);
export const DashboardSnapshotCodec =
  typed<Protocol.DashboardSnapshot>()(DashboardSnapshot);
export const DevTelemetryEventCodec =
  typed<Protocol.DevTelemetryEvent>()(DevTelemetryEvent);
export const HistoryTraceCodec = typed<Protocol.HistoryTrace>()(HistoryTrace);
export const HistorySummaryCodec =
  typed<Protocol.HistorySummary>()(HistorySummary);
export const HistoryFacetsCodec =
  typed<Protocol.HistoryFacets>()(HistoryFacets);
export const VolumeBucketCodec = typed<Protocol.VolumeBucket>()(VolumeBucket);
export const HistoryInfoCodec = typed<Protocol.HistoryInfo>()(HistoryInfo);
export const DocsInfoCodec = typed<Protocol.DocsInfo>()(DocsInfo);
export const DocsSearchHitCodec =
  typed<Protocol.DocsSearchHit>()(DocsSearchHit);
