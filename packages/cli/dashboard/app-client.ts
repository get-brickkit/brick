import { Effect, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";
import {
  createBrickClient,
  type BrickClient,
  type BrickClientOptions,
} from "@brickkit/core/client";
import { ROUTES } from "../src/dashboard-protocol";
import { ApiError, DashboardApi } from "./api";

/**
 * Call the app through the dashboard's `/app` proxy, from the dashboard's own
 * origin, as an Effect. `path` is the app's: `appFetch("/api/admin/queues")`.
 * It fails with an `ApiError` for a non-2xx response; read the body with
 * `HttpClientResponse` (`.json`, `.text`) or `appJson`.
 */
export const appFetch = (
  path: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Effect.Effect<
  HttpClientResponse.HttpClientResponse,
  ApiError,
  DashboardApi
> => DashboardApi.use((api) => api.app(path, init));

/** `appFetch`, with the JSON body decoded by `schema`. */
export const appJson = <
  S extends Schema.Constraint & { readonly DecodingServices: never },
>(
  path: string,
  schema: S,
  init?: Parameters<typeof appFetch>[1],
): Effect.Effect<S["Type"], ApiError, DashboardApi> =>
  appFetch(path, init).pipe(
    Effect.flatMap((response) =>
      response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema as never)),
        Effect.mapError(
          (cause) =>
            new ApiError({
              url: `${ROUTES.app.path}${path}`,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        ),
      ),
    ),
  ) as Effect.Effect<S["Type"], ApiError, DashboardApi>;

/**
 * The app's typed client, calling it through the dashboard's `/app` proxy:
 * `createAppClient<AppContract>({ contract })`, with both from the contract
 * `brick dev` generates. CRUD and other plugin routes need the `contract`
 * value. Headers, the prefix and timeouts are as for `createBrickClient`. Its
 * calls are promises; run one in an Effect with `Effect.tryPromise`.
 */
export function createAppClient<TApp extends Record<string, any>>(
  options: Omit<BrickClientOptions, "baseUrl"> & { contract?: TApp } = {},
): BrickClient<TApp> {
  return createBrickClient<TApp>({
    ...options,
    baseUrl: `${location.origin}${ROUTES.app.path}`,
  });
}
