# @brickkit/telemetry

Traces for a [Brick](https://www.brickkit.dev) app, sent to an OpenTelemetry backend over OTLP/HTTP as JSON.

```sh
bun add @brickkit/telemetry
```

```ts
import * as Brick from "@brickkit/core";
import { telemetry } from "@brickkit/telemetry";

export default Brick.App({
  services: [orders],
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

The name of the service is `resource.serviceName`, or `OTEL_SERVICE_NAME`, or `service.name` in `OTEL_RESOURCE_ATTRIBUTES`; without any of them it is `unknown_service`. `telemetry({ otlp: true })` reads all of it from the `OTEL_*` variables instead. It sends only when `OTEL_TRACES_EXPORTER=otlp` and an endpoint are set.

Each request, action and SQL statement is a span, and so is each run of a schedule or a listener. The spans of outbound `fetch` calls stay in `brick dev` and the dashboard: they are not sent. Spans are sent in batches, and what is left when the app stops. `brick dev` and the dashboard show spans without this package.

It does not work on Cloudflare Workers yet: a Worker may be frozen before a batch is sent.
