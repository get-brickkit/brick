// Puts `telemetry()` in `use` of every app that a test file makes, however it makes it, and prints at the end how many
// spans a collector got. Loaded before the tests by `wire.test.ts` only.
import { afterAll, mock } from "bun:test";
import * as internals from "../../core/src/service-internals";
import { telemetry } from "../src";
import { collector } from "./scenario";

const sink = collector();
const part = telemetry({
  otlp: {
    url: sink.url,
    resource: { serviceName: "wire" },
    exportInterval: "20 millis",
  },
});
const { listedParts } = internals;
mock.module("../../core/src/service-internals", () => ({
  ...internals,
  listedParts: (use: unknown) => [...listedParts(use), part],
}));
// The one difference that a traced app has on the wire, which `wire-shared.ts` reads here.
(globalThis as { wireTraced?: boolean }).wireTraced = true;

afterAll(async () => {
  await Bun.sleep(100);
  console.log(`spans at the collector: ${sink.spans().length}`);
});
