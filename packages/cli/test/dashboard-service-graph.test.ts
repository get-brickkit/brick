import { describe, expect, it } from "bun:test";
import { ATTR, SPAN } from "@brickkit/core/client";
import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { Effect } from "effect";
import {
  ObserveCanvasWidth,
  ServiceGraphPanel,
} from "../dashboard/components/service-graph";
import { DashboardProvider } from "../dashboard/dashboard-provider";
import { initialState } from "../dashboard/state";
import type {
  ArchitectureSnapshot,
  TraceSummary,
} from "../src/dashboard-protocol";

const architecture = {
  generation: 1,
  schema: {
    version: "1",
    services: [
      {
        name: "orders",
        options: {},
        hasDatabase: false,
        tools: [],
        actions: [
          { name: "run", method: "POST", path: "/orders", hasAuthorize: false },
        ],
      },
    ],
  },
} as unknown as ArchitectureSnapshot;

const call = (startMs: number, ms: number): TraceSummary => ({
  traceId: `t${startMs}`,
  name: "POST /orders",
  generation: 1,
  startMs,
  endMs: startMs + ms,
  durationMs: ms,
  status: "ok",
  truncated: false,
  spans: [
    {
      spanId: `a${startMs}`,
      name: `${SPAN.actionPrefix}orders.run`,
      startMs,
      endMs: startMs + ms,
      status: "ok",
      attributes: { [ATTR.service]: "orders" },
      events: [],
    },
  ],
});

describe("ServiceGraphPanel", () => {
  it("tells an edge's kind, call count and average time when the pointer is on it", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene: any = yield* HtmlScene.make(ServiceGraphPanel, {});
          scene.shared(DashboardProvider, {
            ...initialState,
            architecture,
            traces: [call(1_000, 20), call(2_000, 40)],
          });
          scene.expectMount(ObserveCanvasWidth());
          expect(Locator.textOf(scene.root)).not.toContain("Request: 2 calls");
          scene.fire(Locator.attr("data-edge"), "pointerenter");
          expect(Locator.textOf(scene.root)).toContain(
            "Request: 2 calls, 30 ms average",
          );
          scene.fire(Locator.attr("data-edge"), "pointerleave");
          expect(Locator.textOf(scene.root)).not.toContain("Request: 2 calls");
        }),
      ),
    ));
});
