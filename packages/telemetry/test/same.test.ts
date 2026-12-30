import { expect, it } from "bun:test";
import { telemetry } from "../src";
import recorded from "./fixtures/otlp-0.21.json";
import { collector, run, steadyOf } from "./scenario";

// The fixture is what `Brick.App({ telemetry: { otlp } })` of 0.21.0 sent for the same app.
it("a collector gets what 0.21.0 sent, and the last spans when the app stops", async () => {
  const sink = collector();
  try {
    await run({
      use: [
        telemetry({
          otlp: {
            url: sink.url,
            headers: { "x-api-key": "secret" },
            resource: { serviceName: "crm-api" },
            // Longer than the test: only the stop can send.
            exportInterval: "1 minute",
          },
        }),
      ],
    });
    expect(steadyOf(sink.bodies)).toEqual(recorded as never);
    expect(sink.headers[0]!.get("x-api-key")).toBe("secret");
    expect(sink.headers[0]!.get("content-type")).toBe("application/json");
  } finally {
    await sink.stop();
  }
}, 30000);
