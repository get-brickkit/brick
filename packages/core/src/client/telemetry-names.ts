// Names Brick writes into traces and onto globalThis, read by the CLI and its
// dashboard page. Browser-safe: constants only.

export const SPAN = {
  /** `action <service>.<action>` */
  actionPrefix: "action ",
  /** `rpc <service>.<action>` */
  rpcPrefix: "rpc ",
  /** `socket <service>.<name>`: a raw socket connection, from upgrade to close. */
  socketPrefix: "socket ",
  exceptionEvent: "exception",
  /** The span event an `Effect.log` line becomes. */
  logEvent: "log",
} as const;

export const ATTR = {
  httpMethod: "http.request.method",
  httpRoute: "http.route",
  httpStatus: "http.response.status_code",
  urlPath: "url.path",
  /** An outbound request's scheme, host and path. Never the query, credentials, headers or body. */
  urlFull: "url.full",
  serverAddress: "server.address",
  service: "brick.service",
  action: "brick.action",
  /** A webhook delivery: the webhook's name, its event id and what became of it. Never the body or the signature. */
  webhook: "brick.webhook",
  webhookEventId: "brick.webhook.event_id",
  webhookOutcome: "brick.webhook.outcome",
  /** A schedule run: the schedule's name, what started it, which try, its due time and how it ended. */
  schedule: "brick.schedule",
  scheduleTrigger: "brick.schedule.trigger",
  scheduleAttempt: "brick.schedule.attempt",
  scheduleSlot: "brick.schedule.slot",
  scheduleOutcome: "brick.schedule.outcome",
  /** A listener delivery: the listener, the event and which try. */
  listener: "brick.listener",
  listenerEvent: "brick.listener.event",
  listenerAttempt: "brick.listener.attempt",
  /** A `background` run: the name it was given. */
  background: "brick.background",
  /** A raw socket connection: its route name, id, frames and bytes received, and close code. */
  socketName: "brick.socket.name",
  socketId: "brick.socket.id",
  socketMessages: "brick.socket.messages",
  socketBytes: "brick.socket.bytes",
  socketCloseCode: "brick.socket.close_code",
  traceId: "brick.trace_id",
  errorCode: "brick.error.code",
  errorMessage: "brick.error.message",
  errorStatus: "brick.error.status",
  logsDropped: "brick.logs.dropped",
  dbStatement: "db.statement",
  dbSystem: "db.system",
  dbOperation: "db.operation",
  exceptionMessage: "exception.message",
  exceptionStack: "exception.stacktrace",
  logLevel: "log.level",
  logMessage: "log.message",
} as const;

/**
 * `Symbol.for` names shared through globalThis, because the CLI and the app may
 * each hold their own copy of Brick.
 */
export const GLOBAL_SYMBOL = {
  /** Set by the CLI while a dashboard collects logs. */
  logsCapture: "brickkit.logs.capture",
  /** Brick's function that records a log line on the running span. */
  logsRecord: "brickkit.logs.record",
  /** The set of running event hubs, so the CLI can stop them all. */
  eventsStarted: "brickkit.events.started",
  /** The key the dashboard signs `/app/*` identities with. */
  dashboardKey: "brickkit.dashboard.key",
  /** Set by `brick build --compile` while it loads the app, which fills it with the code of its decoders. */
  decodersWanted: "brickkit.core.decoders.wanted",
  /** The host that `brick build` was told, set by its output before the app loads. */
  builtHost: "brickkit.core.built-host",
  /** The in-memory store of finished spans. */
  spans: "brickkit.core.telemetry.spans",
  /**
   * A `Set` of functions that the CLI fills before the app loads: each gets the
   * start and end records of every span, as `SpanStore.subscribe` does.
   */
  spanListeners: "brickkit.core.telemetry.listeners",
} as const;
