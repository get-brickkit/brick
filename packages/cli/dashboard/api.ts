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
import {
  CSRF_HEADER,
  CSRF_VALUE,
  DOCS_PATHS,
  HISTORY_MAX_LIMIT,
  HISTORY_PAGE_SIZE,
  ROUTES,
  docsPageUrl,
  docsSearchUrl,
  historyTraceUrl,
  historyUrl,
  instanceUrl,
  type DocsInfo,
  type DocsSearchHit,
  type HistoryInfo,
  type HistoryResponses,
  type HistoryTrace,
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
import {
  chosen,
  exportUrl,
  mergeFacets,
  mergeSummary,
  mergeTraces,
  mergeVolume,
  type Answer,
} from "./peers";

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

      const historySchema = {
        traces: Schema.Struct({
          total: Schema.Number,
          traces: Schema.Array(HistoryTraceCodec),
          down: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        facets: HistoryFacetsCodec,
        volume: Schema.Array(VolumeBucketCodec),
        summary: HistorySummaryCodec,
      } as const;

      // This instance's name and its peers', from the snapshot; kept once known.
      let known: { local: string; peers: readonly string[] } | undefined;
      const instances = Effect.suspend(() =>
        known
          ? Effect.succeed(known)
          : json(ROUTES.state.path, DashboardSnapshotCodec).pipe(
              Effect.map((snapshot) => {
                known = {
                  local: snapshot.instance ?? "local",
                  peers: snapshot.peers ?? [],
                };
                return known;
              }),
            ),
      );
      const peerOf = (instance: string) =>
        known?.peers.includes(instance) ? instance : undefined;

      const oneHistory = <K extends keyof HistoryResponses>(
        instance: string | undefined,
        endpoint: K,
        params: URLSearchParams,
      ) =>
        json(
          instanceUrl(instance, historyUrl(endpoint, params)),
          historySchema[endpoint] as never,
        ) as Effect.Effect<HistoryResponses[K], ApiError>;

      /**
       * Ask every chosen instance at once; one that fails is left out (and
       * named in `down`) unless none answers, which fails as one would alone.
       */
      const fanOut = <A>(
        names: readonly string[],
        ask: (instance: string) => Effect.Effect<A, ApiError>,
      ): Effect.Effect<Answer<A>[], ApiError> =>
        Effect.forEach(
          names,
          (instance) =>
            ask(instance).pipe(
              Effect.result,
              Effect.map((result) => ({ instance, result })),
            ),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap((results) => {
            const failure = results.find(
              ({ result }) => result._tag === "Failure",
            );
            if (
              failure?.result._tag === "Failure" &&
              results.every(({ result }) => result._tag === "Failure")
            )
              return Effect.fail(failure.result.failure);
            return Effect.succeed(
              results.map(({ instance, result }) =>
                result._tag === "Success"
                  ? { instance, value: result.success }
                  : { instance },
              ),
            );
          }),
        );

      const asking =
        <K extends keyof HistoryResponses>(
          endpoint: K,
          params: URLSearchParams,
        ) =>
        (instance: string) =>
          oneHistory(peerOf(instance), endpoint, params);

      /** An instance's first `need` rows, a page at a time: each answer holds at most `HISTORY_MAX_LIMIT`. */
      const firstRows =
        (query: URLSearchParams, need: number) => (instance: string) =>
          Effect.gen(function* () {
            const traces: HistoryTrace[] = [];
            let total = 0;
            while (traces.length < need) {
              const chunk = new URLSearchParams(query);
              chunk.set("offset", String(traces.length));
              chunk.set(
                "limit",
                String(Math.min(HISTORY_MAX_LIMIT, need - traces.length)),
              );
              const page = yield* oneHistory(peerOf(instance), "traces", chunk);
              total = page.total;
              traces.push(...page.traces);
              if (page.traces.length === 0 || traces.length >= total) break;
            }
            return { total, traces };
          });

      const history = <K extends keyof HistoryResponses>(
        endpoint: K,
        params: URLSearchParams,
      ): Effect.Effect<HistoryResponses[K], ApiError> =>
        Effect.gen(function* () {
          const { local, peers } = yield* instances;
          const query = new URLSearchParams(params);
          const selected = query.getAll("instance");
          query.delete("instance");
          if (peers.length === 0)
            return yield* oneHistory(undefined, endpoint, query);
          const all = [local, ...peers];
          const asked = chosen(all, selected);
          if (endpoint === "traces") {
            const offset = Number(query.get("offset") ?? 0) || 0;
            const limit =
              Number(query.get("limit") ?? HISTORY_PAGE_SIZE) ||
              HISTORY_PAGE_SIZE;
            const answers = yield* fanOut(
              asked,
              firstRows(query, offset + limit),
            );
            return mergeTraces(
              answers,
              query.get("sort") === "slowest" ? "slowest" : "recent",
              offset,
              limit,
            ) as HistoryResponses[K];
          }
          if (endpoint === "facets") {
            // Every instance, so each one's count shows beside it.
            const answers = yield* fanOut(all, asking("facets", query));
            return mergeFacets(
              answers,
              selected,
              query.getAll("outcome"),
            ) as HistoryResponses[K];
          }
          if (endpoint === "summary")
            return mergeSummary(
              yield* fanOut(asked, asking("summary", query)),
            ) as HistoryResponses[K];
          return mergeVolume(
            yield* fanOut(asked, asking("volume", query)),
          ) as HistoryResponses[K];
        });

      return DashboardApi.of({
        state: json(ROUTES.state.path, DashboardSnapshotCodec),
        history: history as DashboardApiShape["history"],
        historyInfo: json(historyUrl(), HistoryInfoCodec),
        // A stored request is on one instance: this one, else the first peer that has it.
        historyTrace: (traceId) =>
          instances.pipe(
            Effect.flatMap(({ local, peers }) => {
              const from = (instance: string) =>
                json(
                  instanceUrl(peerOf(instance), historyTraceUrl(traceId)),
                  TraceSummaryCodec,
                ).pipe(
                  Effect.map((trace) =>
                    peers.length > 0 ? { ...trace, instance } : trace,
                  ),
                );
              return peers.reduce(
                (earlier, peer) =>
                  earlier.pipe(
                    // This instance's refusal says why when no peer has it either.
                    Effect.catch((error) =>
                      from(peer).pipe(Effect.mapError(() => error)),
                    ),
                  ),
                from(local),
              );
            }),
          ),
        historyExportUrl: (params) => exportUrl(params, known?.peers ?? []),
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
