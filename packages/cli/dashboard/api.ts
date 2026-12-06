/*
 * Everything the page asks the dashboard server (and, through `/app`, the app)
 * for, as Effects. All the I/O goes through `DashboardApi`; queries and
 * commands capture it, so a component's `update` and `view` never name it and
 * tests swap it (`DashboardApi.layerMemory`).
 *
 * Each response is decoded with the protocol's Schemas (`schema.ts`), so one of
 * the wrong shape fails here as an `ApiError` instead of reaching a view.
 */
import { Context, Duration, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { componentsOf, type DocsComponents } from "./docs-runtime";
import { ScheduleState } from "./schedules";
import { RunDetail, RunPage } from "./workflows";
import {
  CSRF_HEADER,
  CSRF_VALUE,
  DOCS_PATHS,
  ROUTES,
  docsPageUrl,
  docsSearchUrl,
  historyTraceUrl,
  historyUrl,
  workflowRunsUrl,
  workflowRunUrl,
  type DocsInfo,
  type DocsSearchHit,
  type HistoryEndpoint,
  type HistoryInfo,
  type HistoryResponses,
  type TraceSummary,
  type WorkflowStatus,
} from "../src/dashboard-protocol";
import {
  DashboardSnapshotCodec,
  DocsInfoCodec,
  DocsSearchHitCodec,
  HistoryFacetsCodec,
  HistoryInfoCodec,
  HistorySummaryCodec,
  HistoryTraceCodec,
  TraceSummaryCodec,
  VolumeBucketCodec,
} from "./schema";

/** The dashboard address the proxy serves the app's `path` at. */
export const appUrl = (path: string) =>
  `${ROUTES.app.path}${path.startsWith("/") ? path : `/${path}`}`;

/** A request the server refused or answered with something unreadable. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  /** The address asked for. */
  url: Schema.String,
  /** The HTTP status; absent when no response arrived or it did not decode. */
  status: Schema.optionalKey(Schema.Number),
  message: Schema.String,
}) {}

/** One compiled docs page, as `/api/docs/page/<slugs>` answers. */
export const DocsPageResponse = Schema.Struct({
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  path: Schema.String,
  slugs: Schema.Array(Schema.String),
  toc: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      url: Schema.String,
      depth: Schema.Number,
    }),
  ),
  code: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
export type DocsPageResponse = typeof DocsPageResponse.Type;

/** A request Try it sends to the app through the dashboard's `/api/proxy`. */
export const ProxyRequest = Schema.Struct({
  method: Schema.String,
  /** The app's address to call, with its query. */
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.optionalKey(Schema.String),
  /** The cookie parameters typed into Try it: the only cookie the app is sent. */
  cookie: Schema.optionalKey(Schema.String),
});
export type ProxyRequest = typeof ProxyRequest.Type;

/** The app's answer to a proxied request, whatever its status. */
export const ProxyResponse = Schema.Struct({
  status: Schema.Number,
  /** Lower-cased names, in the order they arrived. */
  headers: Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String }),
  ),
  body: Schema.String,
  durationMs: Schema.Number,
});
export type ProxyResponse = typeof ProxyResponse.Type;

/** What the OpenAPI endpoint answers: the app's documents, in order. */
export type OpenApiDocuments = ReadonlyArray<unknown>;

export interface DashboardApiShape {
  /** `/api/state`: the same snapshot the event stream opens with. */
  readonly state: Effect.Effect<typeof DashboardSnapshotCodec.Type, ApiError>;
  /** One of the history queries (`traces`, `facets`, `volume`, `summary`). */
  readonly history: <K extends keyof HistoryResponses>(
    endpoint: K,
    params: URLSearchParams,
  ) => Effect.Effect<HistoryResponses[K], ApiError>;
  readonly historyInfo: Effect.Effect<HistoryInfo, ApiError>;
  /** One stored request with its spans. */
  readonly historyTrace: (
    traceId: string,
  ) => Effect.Effect<TraceSummary, ApiError>;
  /** The history's CSV export address (the browser downloads it). */
  readonly historyExportUrl: (params: URLSearchParams) => string;
  readonly docsInfo: Effect.Effect<DocsInfo, ApiError>;
  readonly docsSearch: (
    query: string,
  ) => Effect.Effect<ReadonlyArray<DocsSearchHit>, ApiError>;
  readonly docsPage: (
    slugs: ReadonlyArray<string>,
  ) => Effect.Effect<DocsPageResponse, ApiError>;
  /** The project's own docs components (`documentation.components`), bundled by the server; `revision` makes each edit a fresh module. */
  readonly docsComponents: (
    revision: number,
  ) => Effect.Effect<DocsComponents, ApiError>;
  readonly openapi: Effect.Effect<OpenApiDocuments, ApiError>;
  /** Send a request to the app through `/api/proxy`; any status is an answer, not a failure. */
  readonly proxy: (
    request: ProxyRequest,
  ) => Effect.Effect<ProxyResponse, ApiError>;
  readonly schedules: Effect.Effect<
    ReadonlyArray<typeof ScheduleState.Type>,
    ApiError
  >;
  /** Ask the dev server to run a schedule now; `started: false` when it was already running. */
  readonly runSchedule: (
    name: string,
  ) => Effect.Effect<{ readonly started: boolean }, ApiError>;
  /** The runs of the app's workflow engine, newest first; an `@brickkit/effect` app only. */
  readonly workflowRuns: (options: {
    readonly workflow?: string;
    readonly status?: WorkflowStatus;
    readonly limit?: number;
  }) => Effect.Effect<typeof RunPage.Type, ApiError>;
  /** One run with what happened in it; fails with the server's reason ("No workflow run") when there is none. */
  readonly workflowRun: (
    id: string,
  ) => Effect.Effect<typeof RunDetail.Type, ApiError>;
  readonly restart: Effect.Effect<void, ApiError>;
  /** A call to the app through the dashboard's `/app` proxy (`path` is the app's). */
  readonly app: (
    path: string,
    init?: {
      readonly method?: string;
      readonly headers?: Record<string, string>;
      readonly body?: string;
    },
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, ApiError>;
}

export class DashboardApi extends Context.Service<
  DashboardApi,
  DashboardApiShape
>()("dashboard/Api") {
  /** The real thing: HTTP to the dashboard server. Needs an `HttpClient`. */
  static readonly layerHttp = Layer.effect(
    DashboardApi,
    Effect.gen(function* () {
      const unfiltered = yield* HttpClient.HttpClient;
      const client = unfiltered.pipe(HttpClient.filterStatusOk);

      type Failure = {
        readonly message: string;
        readonly response?: { readonly status: number } | undefined;
      };
      const failed = (url: string) => (cause: Failure) =>
        new ApiError({
          url,
          ...(cause.response ? { status: cause.response.status } : {}),
          message: cause.message,
        });

      const json = <
        S extends Schema.Constraint & { readonly DecodingServices: never },
      >(
        url: string,
        schema: S,
        request: HttpClientRequest.HttpClientRequest = HttpClientRequest.get(
          url,
        ),
      ): Effect.Effect<S["Type"], ApiError> =>
        client
          .execute(request)
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema as never)),
            Effect.mapError(failed(url)),
          ) as Effect.Effect<S["Type"], ApiError>;

      // Not `client`: a refusal carries the server's reason ("No workflow run 'x'") as its body, which the developer should read.
      const jsonOrReason = <
        S extends Schema.Constraint & { readonly DecodingServices: never },
      >(
        url: string,
        schema: S,
      ): Effect.Effect<S["Type"], ApiError> =>
        unfiltered.execute(HttpClientRequest.get(url)).pipe(
          Effect.flatMap(
            (response): Effect.Effect<S["Type"], ApiError | Failure> =>
              response.status >= 200 && response.status < 300
                ? (HttpClientResponse.schemaBodyJson(schema as never)(
                    response,
                  ) as Effect.Effect<S["Type"], Failure>)
                : response.text.pipe(
                    Effect.flatMap((text) =>
                      Effect.fail(
                        new ApiError({
                          url,
                          status: response.status,
                          message: text || `HTTP ${response.status}`,
                        }),
                      ),
                    ),
                  ),
          ),
          Effect.mapError((cause) =>
            cause instanceof ApiError ? cause : failed(url)(cause),
          ),
        );

      const historySchema = {
        traces: Schema.Struct({
          total: Schema.Number,
          traces: Schema.Array(HistoryTraceCodec),
        }),
        facets: HistoryFacetsCodec,
        volume: Schema.Array(VolumeBucketCodec),
        summary: HistorySummaryCodec,
      } as const;

      return DashboardApi.of({
        state: json(ROUTES.state.path, DashboardSnapshotCodec),
        history: ((endpoint: keyof HistoryResponses, params: URLSearchParams) =>
          json(
            historyUrl(endpoint, params),
            historySchema[endpoint] as never,
          )) as DashboardApiShape["history"],
        historyInfo: json(historyUrl(), HistoryInfoCodec),
        historyTrace: (traceId) =>
          json(historyTraceUrl(traceId), TraceSummaryCodec),
        historyExportUrl: (params) =>
          historyUrl("export" satisfies HistoryEndpoint, params),
        docsInfo: json(DOCS_PATHS.info, DocsInfoCodec),
        docsSearch: (query) =>
          json(docsSearchUrl(query), Schema.Array(DocsSearchHitCodec)),
        docsPage: (slugs) => json(docsPageUrl([...slugs]), DocsPageResponse),
        docsComponents: (revision) => {
          const url = `${DOCS_PATHS.components}?v=${revision}`;
          return Effect.tryPromise({
            try: () => import(/* @vite-ignore */ url) as Promise<unknown>,
            catch: (cause) =>
              cause instanceof Error ? cause.message : String(cause),
          }).pipe(
            Effect.map(componentsOf),
            // The module did not load; the server's own answer says why (a build error).
            Effect.catch((reason) =>
              unfiltered.execute(HttpClientRequest.get(url)).pipe(
                Effect.flatMap((response) =>
                  response.status >= 400
                    ? response.text
                    : Effect.succeed(reason),
                ),
                Effect.orElseSucceed(() => reason),
                Effect.flatMap((message) =>
                  Effect.fail(new ApiError({ url, message })),
                ),
              ),
            ),
          );
        },
        openapi: json(ROUTES.openapi.path, Schema.Array(Schema.Unknown)),
        proxy: (input) => {
          const target = new URLSearchParams({ url: input.url });
          if (input.cookie) target.set("cookie", input.cookie);
          const url = `${ROUTES.proxy.path}?${target}`;
          let request = HttpClientRequest.make(
            input.method.toUpperCase() as "GET",
          )(url);
          // The body first: `bodyText` sets `content-type: text/plain`, which the typed headers must override.
          if (input.body !== undefined)
            request = HttpClientRequest.bodyText(request, input.body);
          for (const [name, value] of Object.entries(input.headers))
            request = HttpClientRequest.setHeader(request, name, value);
          return unfiltered.execute(request).pipe(
            Effect.flatMap((response) =>
              response.text.pipe(
                Effect.map((body) => ({
                  status: response.status,
                  headers: Object.entries(response.headers).map(
                    ([name, value]) => ({ name, value }),
                  ),
                  body,
                })),
              ),
            ),
            Effect.timed,
            Effect.map(([duration, answer]) => ({
              ...answer,
              durationMs: Duration.toMillis(duration),
            })),
            Effect.mapError(failed(url)),
          );
        },
        schedules: json(ROUTES.schedules.path, Schema.Array(ScheduleState)),
        // Not `client`: a refusal carries the server's reason ("No schedule named 'x'") as its body, which the developer should read.
        runSchedule: (name) => {
          const url = `${ROUTES.schedules.path}/${encodeURIComponent(name)}`;
          return unfiltered.execute(HttpClientRequest.post(url)).pipe(
            Effect.flatMap(
              (
                response,
              ): Effect.Effect<
                { readonly started: boolean },
                ApiError | Failure
              > =>
                response.status >= 200 && response.status < 300
                  ? HttpClientResponse.schemaBodyJson(
                      Schema.Struct({ started: Schema.Boolean }),
                    )(response)
                  : response.text.pipe(
                      Effect.flatMap((text) =>
                        Effect.fail(
                          new ApiError({
                            url,
                            status: response.status,
                            message: text || `HTTP ${response.status}`,
                          }),
                        ),
                      ),
                    ),
            ),
            Effect.mapError((cause) =>
              cause instanceof ApiError ? cause : failed(url)(cause),
            ),
          );
        },
        workflowRuns: (options) =>
          jsonOrReason(workflowRunsUrl(options), RunPage),
        workflowRun: (id) => jsonOrReason(workflowRunUrl(id), RunDetail),
        restart: client
          .execute(
            HttpClientRequest.post(ROUTES.restart.path).pipe(
              HttpClientRequest.setHeader(CSRF_HEADER, CSRF_VALUE),
            ),
          )
          .pipe(Effect.asVoid, Effect.mapError(failed(ROUTES.restart.path))),
        app: (path, init) => {
          const url = appUrl(path);
          const method = (init?.method ?? "GET").toUpperCase();
          let request = HttpClientRequest.make(method as "GET")(url);
          // The body first: `bodyText` sets `content-type: text/plain`, which the caller's headers must override.
          if (init?.body !== undefined)
            request = HttpClientRequest.bodyText(request, init.body);
          for (const [name, value] of Object.entries(init?.headers ?? {}))
            request = HttpClientRequest.setHeader(request, name, value);
          return client.execute(request).pipe(Effect.mapError(failed(url)));
        },
      });
    }),
  );
}
