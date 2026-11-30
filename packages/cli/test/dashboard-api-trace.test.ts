import { describe, expect, it } from "bun:test";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { Effect } from "effect";
import { ApiTrace } from "../dashboard/components/api-trace";
import { Waterfall } from "../dashboard/components/waterfall";
import { DashboardProvider } from "../dashboard/dashboard-provider";
import { initialState } from "../dashboard/state";
import type { TraceSummary } from "../src/dashboard-protocol";

const trace: TraceSummary = {
  traceId: "t1",
  name: "POST /api/users/get-user",
  method: "POST",
  route: "/api/users/get-user",
  httpStatus: 200,
  generation: 1,
  startMs: 1000,
  endMs: 1010,
  durationMs: 10,
  status: "ok",
  truncated: false,
  service: "users",
  action: "getUser",
  spans: [
    {
      spanId: "a",
      name: "POST /api/users/get-user",
      startMs: 1000,
      endMs: 1010,
      status: "ok",
      attributes: { "brick.span.kind": "request" },
      events: [],
    },
    {
      spanId: "b",
      parentSpanId: "a",
      name: "action users.getUser",
      startMs: 1002,
      endMs: 1006,
      status: "ok",
      attributes: { "brick.span.kind": "action", "brick.action": "getUser" },
      events: [],
    },
  ],
};

const scene = <C extends Parameters<typeof HtmlScene.make>[0]>(
  component: C,
  props: Parameters<typeof HtmlScene.make<C>>[1],
  test: (s: any) => void,
) =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        test(yield* HtmlScene.make(component, props));
      }),
    ),
  );

/** The tree's nodes of one kind, in document order. */
const nodes = (root: unknown, tag: string): any[] => {
  const found: any[] = [];
  const walk = (node: any) => {
    if (node?._tag === tag) found.push(node);
    for (const child of node?.children ?? []) walk(child);
  };
  walk(root);
  return found;
};

describe("ApiTrace", () => {
  it("waits for the trace", () =>
    scene(ApiTrace, { traceId: "t1" }, (s) => {
      s.shared(DashboardProvider, initialState);
      s.expect(Locator.text("Waiting for the app's trace…")).toExist();
    }));

  it("puts the request's spans in the waterfall, not a plain list", () =>
    scene(ApiTrace, { traceId: "t1" }, (s) => {
      s.shared(DashboardProvider, { ...initialState, traces: [trace] });
      s.expect(Locator.text("users.getUser · 10 ms · 2 spans")).toExist();
      // The same waterfall component as the request drawer's, given the trace.
      const children = nodes(s.root, "Child");
      expect(children.length).toBe(1);
      expect(children[0].props.trace.traceId).toBe("t1");
      expect(s.all(Locator.tag("li")).length).toBe(0);
    }));
});

describe("Waterfall", () => {
  it("draws a row per span, nested, and opens a span's attributes on press", () =>
    scene(Waterfall, { trace, now: 2000 }, (s) => {
      s.expect(Locator.text("Other")).toExist();
      s.expect(Locator.text("Action")).toExist();
      const rows = s.all(HtmlLocator.role("button"));
      expect(rows.length).toBe(2);
      const action = HtmlLocator.role("button", { name: /action users/ });
      s.click(action).expect(Locator.text("brick.action")).toExist();
      // Pressing it again closes it.
      s.click(action).expect(Locator.text("brick.action")).toBeAbsent();
    }));
});
