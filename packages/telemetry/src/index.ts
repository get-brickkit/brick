import { APP_PART, type AppPart } from "@brickkit/core/part";
import { Context, Effect, Exit, Layer, Tracer } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  OtlpResource,
  OtlpSerialization,
  OtlpTracer,
} from "effect/observability";

/** Where the spans go, over OTLP/HTTP as JSON. */
export interface OtlpOptions {
  /** The traces endpoint, such as `http://localhost:4318/v1/traces`. */
  url: string;
  /** Request headers, such as an API key. */
  headers?: Record<string, string>;
  /** Names the service in the backend. Without a name here or in the `OTEL_*` variables it is `unknown_service`, as OpenTelemetry says. */
  resource?: {
    serviceName?: string;
    serviceVersion?: string;
    attributes?: Record<string, unknown>;
  };
  /** How often a batch is sent, as a Duration (default `"5 seconds"`). */
  exportInterval?: Parameters<typeof OtlpTracer.layer>[0]["exportInterval"];
}

export interface TelemetryOptions {
  /**
   * Export spans over OTLP/HTTP (JSON). An object names the endpoint; `true`
   * reads the standard `OTEL_EXPORTER_OTLP_ENDPOINT` (or `_TRACES_ENDPOINT`),
   * `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` and `OTEL_SDK_DISABLED`,
   * and exports only when `OTEL_TRACES_EXPORTER=otlp` and an endpoint are set.
   * Spans still go to Brick's store too.
   */
  otlp: true | OtlpOptions;
}

/** `resource`, with a name when neither it nor the `OTEL_*` variables have one: without it no span could be made. */
const named = (resource: OtlpOptions["resource"]) =>
  Effect.map(Effect.exit(OtlpResource.fromConfig(resource)), (read) =>
    Exit.isSuccess(read)
      ? resource
      : { ...resource, serviceName: "unknown_service" },
  );

/**
 * Traces for an app: a span for each request, action and SQL statement, sent to
 * an OpenTelemetry backend. The spans of outbound `fetch` calls stay in
 * `brick dev` and the dashboard: they are not sent. Spans are sent in batches in
 * the background, and what is left when the app stops.
 *
 * @throws Without `otlp`.
 * @example
 * Brick.App({
 *   services: [orders],
 *   use: [telemetry({ otlp: { url: "http://localhost:4318/v1/traces" } })],
 * });
 */
export function telemetry(options: TelemetryOptions): AppPart {
  const otlp = options?.otlp;
  if (!otlp)
    throw new Error(
      "Brick: telemetry() needs `otlp`, as nothing else would read the spans it records. Write telemetry({ otlp: { url } }), or telemetry({ otlp: true }) to read the OTEL_* variables.",
    );
  const exporter = (
    otlp === true
      ? Layer.unwrap(
          Effect.map(named(undefined), (resource) =>
            OtlpTracer.layerFromConfig({ resource }),
          ),
        )
      : Layer.unwrap(
          Effect.map(named(otlp.resource), (resource) =>
            OtlpTracer.layer({
              url: otlp.url,
              ...(otlp.headers && { headers: otlp.headers }),
              ...(resource && { resource }),
              ...(otlp.exportInterval && {
                exportInterval: otlp.exportInterval,
              }),
            }),
          ),
        )
  ).pipe(
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );
  return {
    [APP_PART]: true,
    // The exporter's layer holds the OTLP tracer too, though it is typed as the flusher.
    spans: Effect.map(Layer.build(exporter), (built) =>
      Context.get(built, Tracer.Tracer),
    ),
  };
}
