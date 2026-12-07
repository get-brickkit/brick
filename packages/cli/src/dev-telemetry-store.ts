import type { Attributes } from "@opentelemetry/api";
import type { ApiDocument } from "@brickkit/core";
import {
  ATTR,
  LIVE_LIMITS,
  SPAN,
  type ApiSnapshot,
  type ArchitectureSchema,
  type ArchitectureSnapshot,
  type DevTelemetryEvent,
  type DevTelemetrySnapshot,
  type DocsSnapshot,
  type PeerSyncStatus,
  type FailureSummary,
  type ReloadSummary,
  type SerializedError,
  type SpanEndRecord,
  type SpanOutcome,
  type SpanStartRecord,
  type TelemetryRecord,
  type TraceSpan,
  type TraceSummary,
  type WorkerErrorPhase,
} from "./dashboard-protocol";
import {
  actionSpan,
  CLIENT_ERROR,
  findException,
  isListedRequest,
  outcomeOf,
  stringAttribute,
} from "./dashboard-query";

const LIMITS = { ...LIVE_LIMITS, spansPerTrace: 500 };

const WORKER_FAILURE_CODES: Record<WorkerErrorPhase, string> = {
  startup: "STARTUP_FAILED",
  uncaught: "UNCAUGHT_EXCEPTION",
  "unhandled-rejection": "UNHANDLED_REJECTION",
};

interface TraceEntry {
  traceId: string;
  generation: number;
  spans: Map<string, TraceSpan>;
  rootSpanId?: string;
  name: string;
  method?: string;
  route?: string;
  path?: string;
  httpStatus?: number;
  startMs: number;
  endMs?: number;
  status: SpanOutcome;
  failureRecorded: boolean;
  truncated: boolean;
  message?: string;
}

/**
 * Supervisor-side history of requests, failures, and reloads. It lives in the
 * parent process, so it survives application restarts.
 */
export class DevTelemetryStore {
  readonly #traces = new Map<string, TraceEntry>();
  readonly #jobs: TraceSummary[] = [];
  readonly #failures: FailureSummary[] = [];
  #peers: PeerSyncStatus[] | undefined;
  readonly #reloads: ReloadSummary[] = [];
  readonly #listeners = new Set<(event: DevTelemetryEvent) => void>();
  readonly #history: { saveTrace(trace: TraceSummary): void } | undefined;
  #architecture: ArchitectureSnapshot | null = null;
  #api: ApiSnapshot | null = null;
  #docs: DocsSnapshot | null = null;
  #inspector: { port: number; token: string; workflows: boolean } | undefined;
  #apiDocuments: ApiDocument[] = [];
  #sequence = 0;
  #generation = 0;

  /** Finished requests are also kept in `history`, when given. */
  constructor(
    options: { history?: { saveTrace(trace: TraceSummary): void } } = {},
  ) {
    this.#history = options.history;
  }

  /** Replace the architecture with the one from the latest successful start. */
  setArchitecture(schema: ArchitectureSchema, generation: number): void {
    this.#architecture = { generation, schema };
    this.#emit({ type: "architecture", architecture: this.#architecture });
  }

  ingest(records: TelemetryRecord[], generation: number): void {
    const touched = new Set<TraceEntry>();
    for (const record of records) {
      const timeMs = record.phase === "start" ? record.startMs : record.endMs;
      const entry = this.#entry(record.traceId, generation, timeMs);
      touched.add(entry);
      if (record.phase === "start") this.#start(entry, record);
      else this.#end(entry, record);
    }
    for (const entry of touched) {
      const trace = summarize(entry);
      if (!isListedRequest(trace)) {
        // A finished background span would only crowd requests out of the cap;
        // one that logged is kept apart, for the Logs view.
        if (entry.rootSpanId !== undefined && entry.endMs !== undefined) {
          this.#traces.delete(entry.traceId);
          if (hasLogLines(trace)) this.#addJob(trace);
        }
        continue;
      }
      this.#emit({ type: "trace", trace });
      // A request cut off by a restart is not a result worth keeping, and one
      // still running will be saved when it finishes.
      if (entry.status === "ok" || entry.status === "error") {
        this.#history?.saveTrace(trace);
      }
    }
  }

  #addJob(trace: TraceSummary): void {
    this.#jobs.unshift(trace);
    if (this.#jobs.length > LIMITS.jobs) this.#jobs.length = LIMITS.jobs;
    this.#emit({ type: "job", trace });
  }

  recordWorkerError(
    phase: WorkerErrorPhase,
    error: SerializedError,
    generation: number,
  ): void {
    this.#pushFailure({
      phase,
      code: WORKER_FAILURE_CODES[phase],
      message: error.message,
      stack: error.stack,
      generation,
    });
  }

  recordReload(reload: Omit<ReloadSummary, "id" | "at">): void {
    const summary: ReloadSummary = {
      id: ++this.#sequence,
      at: Date.now(),
      ...reload,
    };
    this.#reloads.unshift(summary);
    if (this.#reloads.length > LIMITS.reloads) {
      this.#reloads.length = LIMITS.reloads;
    }
    this.#emit({ type: "reload", reload: summary });
  }

  /** Newest generation; spans reported without a process identity belong to it. */
  get latestGeneration(): number {
    return this.#generation;
  }

  /** Begin a generation when an application process loads, and record the reload. */
  startGeneration(detail?: string): number {
    this.#generation += 1;
    this.recordReload({
      kind: "started",
      generation: this.#generation,
      detail,
    });
    return this.#generation;
  }

  /** Mark requests still running in a process that has exited as interrupted. */
  interruptGeneration(generation: number): void {
    const now = Date.now();
    for (const entry of this.#traces.values()) {
      if (entry.generation !== generation || entry.status !== "running")
        continue;
      entry.status = "interrupted";
      entry.endMs = now;
      for (const span of entry.spans.values()) {
        if (span.status !== "running") continue;
        span.status = "interrupted";
        span.endMs = now;
      }
      this.#emit({ type: "trace", trace: summarize(entry) });
    }
  }

  /** Replace the OpenAPI documents with the ones from the latest start. */
  setApiDocuments(documents: ApiDocument[], appUrl?: string): void {
    this.#apiDocuments = documents;
    this.#api = {
      revision: (this.#api?.revision ?? 0) + 1,
      ...(appUrl ? { appUrl } : {}),
      titles: documents.map((item) => item.title),
    };
    this.#emit({ type: "api", api: this.#api });
  }

  /** Set what the Docs tab shows; null when the app has no documentation. */
  /** How the copy of each peer's history goes (`dashboard.peers`). */
  setPeers(peers: PeerSyncStatus[]): void {
    this.#peers = peers;
    this.#emit({ type: "peers", peers });
  }

  setDocs(docs: DocsSnapshot | null): void {
    this.#docs = docs;
    this.#emit({ type: "docs", docs });
  }

  /**
   * Set where the app serves its workflow runs and schedules, or
   * `undefined` when it stops. The address stays here: the snapshot says only
   * whether it serves workflow runs.
   */
  setInspector(
    target: { port: number; token: string; workflows: boolean } | undefined,
  ): void {
    this.#inspector = target;
    this.#emit({ type: "inspector", inspector: Boolean(target?.workflows) });
  }

  /** The architecture as the app last reported it, without building the whole snapshot. */
  architecture(): ArchitectureSnapshot | null {
    return this.#architecture;
  }

  /** Whether the app serves the workflow runs, not only the schedules. */
  servesWorkflows(): boolean {
    return Boolean(this.#inspector?.workflows);
  }

  /** Where the dashboard proxies the workflow runs and schedules, when the app serves them. */
  inspectorTarget(): { port: number; token: string } | undefined {
    return this.#inspector;
  }

  /** What the APIs view knows about the documents, without the documents. */
  apiSnapshot(): ApiSnapshot | null {
    return this.#api;
  }

  /** The documents themselves; the snapshot carries only their names. */
  apiDocuments(): ApiDocument[] {
    return this.#apiDocuments;
  }

  snapshot(): DevTelemetrySnapshot {
    return {
      traces: [...this.#traces.values()]
        .reverse()
        .map(summarize)
        .filter(isListedRequest),
      jobs: [...this.#jobs],
      failures: [...this.#failures],
      reloads: [...this.#reloads],
      architecture: this.#architecture,
      api: this.#api,
      docs: this.#docs,
      inspector: Boolean(this.#inspector?.workflows),
      ...(this.#peers ? { peers: this.#peers } : {}),
    };
  }

  subscribe(listener: (event: DevTelemetryEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #entry(traceId: string, generation: number, timeMs: number): TraceEntry {
    let entry = this.#traces.get(traceId);
    if (!entry) {
      entry = {
        traceId,
        generation,
        spans: new Map(),
        name: "",
        startMs: timeMs,
        status: "running",
        failureRecorded: false,
        truncated: false,
      };
      this.#traces.set(traceId, entry);
      if (this.#traces.size > LIMITS.traces) {
        const oldest = this.#traces.keys().next().value;
        if (oldest !== undefined) this.#traces.delete(oldest);
      }
    }
    return entry;
  }

  #start(entry: TraceEntry, record: SpanStartRecord): void {
    entry.startMs = Math.min(entry.startMs, record.startMs);
    // The local root has no parent here: either none, or a remote caller's span
    // from an incoming traceparent. Children start after it in this process.
    const parentIsLocal =
      record.parentSpanId !== undefined && entry.spans.has(record.parentSpanId);
    const method = stringAttribute(record.attributes, ATTR.httpMethod);
    // The Effect tracer reports a request's child spans before the request's
    // own, so a request that arrives later takes over from the child.
    const takesOver =
      entry.rootSpanId !== undefined &&
      entry.method === undefined &&
      method !== undefined;
    if (!parentIsLocal && (entry.rootSpanId === undefined || takesOver)) {
      entry.rootSpanId = record.spanId;
      entry.name = record.name;
      entry.method = method;
      entry.route = stringAttribute(record.attributes, ATTR.httpRoute);
      entry.path = stringAttribute(record.attributes, ATTR.urlPath);
      if (takesOver) {
        entry.status = "running";
        entry.endMs = undefined;
        entry.httpStatus = undefined;
      }
    }
    if (entry.spans.size >= LIMITS.spansPerTrace) {
      entry.truncated = true;
      return;
    }
    entry.spans.set(record.spanId, {
      spanId: record.spanId,
      parentSpanId: record.parentSpanId,
      name: record.name,
      startMs: record.startMs,
      status: "running",
      attributes: record.attributes,
      events: [],
    });
  }

  #end(entry: TraceEntry, record: SpanEndRecord): void {
    const existing = entry.spans.get(record.spanId);
    const span: TraceSpan = existing ?? {
      spanId: record.spanId,
      name: record.name,
      startMs: record.endMs,
      status: "running",
      attributes: {},
      events: [],
    };
    if (!existing) {
      if (entry.spans.size < LIMITS.spansPerTrace) {
        entry.spans.set(record.spanId, span);
      } else {
        entry.truncated = true;
      }
    }
    span.endMs = record.endMs;
    span.status = record.status === "error" ? "error" : "ok";
    span.statusMessage = record.statusMessage;
    span.attributes = { ...span.attributes, ...record.attributes };
    span.events = record.events;

    const code = stringAttribute(record.attributes, ATTR.errorCode);
    // The request span repeats the code of the action span that failed first.
    if (
      code !== undefined &&
      !(entry.failureRecorded && record.spanId === entry.rootSpanId)
    ) {
      const exception = findException(record.events);
      this.#pushFailure({
        phase: "request",
        code,
        message:
          stringAttribute(exception, ATTR.exceptionMessage) ??
          stringAttribute(record.attributes, ATTR.errorMessage) ??
          code,
        status: numberAttribute(record.attributes, ATTR.errorStatus),
        stack: stringAttribute(exception, ATTR.exceptionStack),
        traceId: entry.traceId,
        route: entry.route,
        service: stringAttribute(record.attributes, ATTR.service),
        action: stringAttribute(record.attributes, ATTR.action),
        generation: entry.generation,
      });
      entry.failureRecorded = true;
    }

    if (record.spanId !== entry.rootSpanId) return;
    // The request's own span starts after its children, so it names the route late.
    for (const failure of this.#failures)
      if (failure.traceId === entry.traceId) failure.route ??= entry.route;
    entry.endMs = record.endMs;
    entry.httpStatus = numberAttribute(record.attributes, ATTR.httpStatus);
    // Server faults make the trace an error. Client errors still show in the
    // Errors tab, so a raw route's 401 is visible without a coded failure.
    const status = entry.httpStatus ?? 0;
    const outcome = outcomeOf({
      status: record.status === "error" ? "error" : "ok",
      httpStatus: entry.httpStatus,
    });
    entry.status = outcome === "server" ? "error" : "ok";
    if (outcome !== "ok" && !entry.failureRecorded) {
      const exception = findException(record.events);
      this.#pushFailure({
        phase: "request",
        code: status >= CLIENT_ERROR ? `HTTP_${status}` : "UNHANDLED_ERROR",
        message:
          stringAttribute(exception, ATTR.exceptionMessage) ??
          record.statusMessage ??
          describeResponse(entry, status),
        status: entry.httpStatus,
        stack: stringAttribute(exception, ATTR.exceptionStack),
        traceId: entry.traceId,
        route: entry.route,
        generation: entry.generation,
      });
      entry.failureRecorded = true;
    }
  }

  #pushFailure(failure: Omit<FailureSummary, "id" | "at">): void {
    const entry: FailureSummary = {
      id: ++this.#sequence,
      at: Date.now(),
      ...failure,
    };
    this.#failures.unshift(entry);
    if (this.#failures.length > LIMITS.failures) {
      this.#failures.length = LIMITS.failures;
    }
    // The request keeps the first reason it failed, to show beside it.
    const trace =
      failure.traceId === undefined
        ? undefined
        : this.#traces.get(failure.traceId);
    if (trace) trace.message ??= failure.message;
    this.#emit({ type: "failure", failure: entry });
  }

  #emit(event: DevTelemetryEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        this.#listeners.delete(listener);
        console.warn(
          "[Brick-TS] A dashboard client stopped receiving updates:",
          error,
        );
      }
    }
  }
}

const hasLogLines = (trace: TraceSummary) =>
  trace.spans.some((span) =>
    span.events.some((event) => event.name === SPAN.logEvent),
  );

function summarize(entry: TraceEntry): TraceSummary {
  const spans = [...entry.spans.values()].sort((a, b) => a.startMs - b.startMs);
  const action = actionSpan(spans);
  return {
    traceId: entry.traceId,
    name: entry.name || spans[0]?.name || entry.traceId,
    method: entry.method,
    route: entry.route,
    path: entry.path,
    httpStatus: entry.httpStatus,
    generation: entry.generation,
    startMs: entry.startMs,
    endMs: entry.endMs,
    durationMs:
      entry.endMs === undefined ? undefined : entry.endMs - entry.startMs,
    status: entry.status,
    truncated: entry.truncated,
    service: stringAttribute(action?.attributes, ATTR.service),
    action: stringAttribute(action?.attributes, ATTR.action),
    message: entry.message,
    spans,
  };
}

function describeResponse(entry: TraceEntry, status: number): string {
  const target = entry.path ?? entry.route ?? entry.name;
  const request = entry.method ? `${entry.method} ${target}` : target;
  return status ? `${request} returned ${status}` : request;
}

function numberAttribute(
  attributes: Attributes | undefined,
  key: string,
): number | undefined {
  const value = attributes?.[key];
  return typeof value === "number" ? value : undefined;
}
