// Type tests only: `tsc` checks them, nothing runs.
import * as Brick from "../../core/src";
import { telemetry } from "../src";

export const used = Brick.App({
  services: [],
  use: [telemetry({ otlp: true }), telemetry({ otlp: { url: "http://x" } })],
});

// @ts-expect-error the option moved to this package
Brick.App({ services: [], telemetry: true });
// @ts-expect-error `false` too
Brick.App({ services: [], telemetry: false });
// @ts-expect-error the old object form
Brick.App({ services: [], telemetry: { otlp: true } });
const options = { services: [], telemetry: { otlp: true as const } };
// @ts-expect-error options that come from a variable
Brick.App(options);

// @ts-expect-error without `otlp` nobody reads the spans
telemetry({});
// @ts-expect-error without options
telemetry();
// @ts-expect-error there is no "off"
telemetry({ otlp: false });

// @ts-expect-error a service is no part
Brick.App({ services: [], use: [Brick.Service("types")] });
