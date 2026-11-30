/*
 * Everything the page asks the dashboard server (and, through `/app`, the app)
 * for, as Effects. All the I/O goes through `DashboardApi`; queries and
 * commands capture it, so a component's `update` and `view` never name it and
 * tests swap it (`DashboardApi.layerMemory`).
 *
 * Each response is decoded with the protocol's Schemas (`schema.ts`), so one of
 * the wrong shape fails here as an `ApiError` instead of reaching a view.
 */
import { Context, Effect, Layer, Schema } from "effect";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import type { ScheduleState } from "@brickkit/core";
import {
  CSRF_HEADER,
  CSRF_VALUE,
  DOCS_PATHS,
  ROUTES,
  docsPageUrl,
  docsSearchUrl,
  historyTraceUrl,
  historyUrl,
  type DocsInfo,
  type DocsSearchHit,
  type HistoryEndpoint,
  type HistoryInfo,
  type HistoryResponses,
  type TraceSummary,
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
    Schema.Struct({ title: Schema.String, url: Schema.String, depth: Schema.Number }),
  ),
  code: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
export type DocsPageResponse = typeof DocsPageResponse.Type;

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
  readonly historyTrace: (traceId: string) => Effect.Effect<TraceSummary, ApiError>;
  /** The history's CSV export address (the browser downloads it). */
  readonly historyExportUrl: (params: URLSearchParams) => string;
  readonly docsInfo: Effect.Effect<DocsInfo, ApiError>;
  readonly docsSearch: (query: string) => Effect.Effect<ReadonlyArray<DocsSearchHit>, ApiError>;
  readonly docsPage: (slugs: ReadonlyArray<string>) => Effect.Effect<DocsPageResponse, ApiError>;
  readonly openapi: Effect.Effect<OpenApiDocuments, ApiError>;
  readonly schedules: Effect.Effect<ReadonlyArray<ScheduleState>, ApiError>;
  /** Ask the dev server to run a schedule now; `started: false` when it was already running. */
  readonly runSchedule: (name: string) => Effect.Effect<{ readonly started: boolean }, ApiError>;
  readonly restart: Effect.Effect<void, ApiError>;
  /** A call to the app through the dashboard's `/app` proxy (`path` is the app's). */
  readonly app: (
    path: string,
    init?: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string },
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, ApiError>;
}

export class DashboardApi extends Context.Service<DashboardApi, DashboardApiShape>()(
  "dashboard/Api",
) {
  /** The real thing: HTTP to the dashboard server. Needs an `HttpClient`. */
  static readonly layerHttp = Layer.effect(
    DashboardApi,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

      const failed = (url: string) => (cause: { readonly message: string; readonly response?: { readonly status: number } | undefined }) =>
        new ApiError({
          url,
          ...(cause.response ? { status: cause.response.status } : {}),
          message: cause.message,
        });

      const json = <S extends Schema.Constraint & { readonly DecodingServices: never }>(
        url: string,
        schema: S,
        request: HttpClientRequest.HttpClientRequest = HttpClientRequest.get(url),
      ): Effect.Effect<S["Type"], ApiError> =>
        client.execute(request).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema as never)),
          Effect.mapError(failed(url)),
        ) as Effect.Effect<S["Type"], ApiError>;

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
          json(historyUrl(endpoint, params), historySchema[endpoint] as never)) as DashboardApiShape["history"],
        historyInfo: json(historyUrl(), HistoryInfoCodec),
        historyTrace: (traceId) => json(historyTraceUrl(traceId), TraceSummaryCodec),
        historyExportUrl: (params) => historyUrl("export" satisfies HistoryEndpoint, params),
        docsInfo: json(DOCS_PATHS.info, DocsInfoCodec),
        docsSearch: (query) => json(docsSearchUrl(query), Schema.Array(DocsSearchHitCodec)),
        docsPage: (slugs) => json(docsPageUrl([...slugs]), DocsPageResponse),
        openapi: json(ROUTES.openapi.path, Schema.Array(Schema.Unknown)),
        schedules: json(
          ROUTES.schedules.path,
          Schema.Array(Schema.declare((value: unknown): value is ScheduleState => typeof value === "object" && value !== null)),
        ),
        runSchedule: (name) =>
          json(
            `${ROUTES.schedules.path}/${encodeURIComponent(name)}`,
            Schema.Struct({ started: Schema.Boolean }),
            HttpClientRequest.post(`${ROUTES.schedules.path}/${encodeURIComponent(name)}`),
          ),
        restart: client
          .execute(
            HttpClientRequest.post(ROUTES.restart.path).pipe(
              HttpClientRequest.setHeader(CSRF_HEADER, CSRF_VALUE),
            ),
          )
          .pipe(Effect.asVoid, Effect.mapError(failed(ROUTES.restart.path))),
        app: (path, init) => {
          const url = `${ROUTES.app.path}${path.startsWith("/") ? path : `/${path}`}`;
          const method = (init?.method ?? "GET").toUpperCase();
          let request = HttpClientRequest.make(method as "GET")(url);
          for (const [name, value] of Object.entries(init?.headers ?? {}))
            request = HttpClientRequest.setHeader(request, name, value);
          if (init?.body !== undefined) request = HttpClientRequest.bodyText(request, init.body);
          return client.execute(request).pipe(Effect.mapError(failed(url)));
        },
      });
    }),
  );
}
