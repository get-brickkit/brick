# Traces over OTLP

Docs: `https://www.brickkit.dev/docs/logging-and-tracing.md`

The exporter is a package of its own: `bun add @brickkit/core @brickkit/telemetry`, with the same version for every `@brickkit` package.

```ts title="src/app.ts"
import * as Brick from "@brickkit/core";
import { telemetry } from "@brickkit/telemetry";

export default Brick.App({
  services: [],
  use: [
    telemetry({
      otlp: {
        url: "http://localhost:4318/v1/traces",
        resource: { serviceName: "orders" },
      },
    }),
  ],
});
```

- `telemetry({ otlp: true })` reads the `OTEL_*` variables. It sends only when `OTEL_TRACES_EXPORTER=otlp` and an endpoint are set.
- `otlp` is required. The option `telemetry` of `Brick.App` is gone: any value, `false` too, stops the app.
- Without a name in `resource.serviceName`, `OTEL_SERVICE_NAME` or `OTEL_RESOURCE_ATTRIBUTES`, the service is `unknown_service`.
- `brick dev` and the `dashboard` option record and show spans without the package.
- An app records spans, and answers with `traceparent`, only with the package, a `dashboard`, or `brick dev`.
- Spans are sent in batches, and what is left when the app stops. Spans only, no logs or metrics.
- The spans of outbound `fetch` calls stay in `brick dev` and the dashboard: they are not sent.
- It does not work on Cloudflare Workers yet: a Worker may be frozen before a batch is sent.
