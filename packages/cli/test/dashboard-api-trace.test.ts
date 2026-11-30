import { describe, expect, it } from "bun:test";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { ApiTrace } from "../dashboard/components/api-trace";
import {
  Waterfall,
  flattenItems,
  waterfallItems,
} from "../dashboard/components/waterfall";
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
  const UiWaterfall = Html.customElement({
    tag: "ui-waterfall",
    events: {
      valuechange: Schema.Struct({ value: Schema.NullOr(Schema.String) }),
    },
  });

  it("gives UI SDK's waterfall the spans nested by parent, in milliseconds from the start", () =>
    scene(Waterfall, { trace, now: 2000 }, (s) => {
      s.expect(Locator.text("Other")).toExist();
      s.expect(Locator.text("Action")).toExist();
      const rows = s.all(Locator.tag("ui-waterfall-row"));
      expect(rows.length).toBe(2);
      const element = s.get(Locator.tag("ui-waterfall"));
      expect(element.props.items).toEqual([
        {
          value: "a",
          label: "POST /api/users/get-user",
          start: 0,
          duration: 10,
          children: [
            {
              value: "b",
              label: "action users.getUser",
              start: 2,
              duration: 4,
            },
          ],
        },
      ]);
      expect(element.props.range).toEqual([0, 10]);
      expect(element.props.expanded).toEqual(["a"]);
    }));

  it("opens a span's attributes when the waterfall selects it, and closes them", () =>
    scene(Waterfall, { trace, now: 2000 }, (s) => {
      s.expect(Locator.text("brick.action")).toBeAbsent();
      s.fireElement(UiWaterfall, Locator.tag("ui-waterfall"), "valuechange", {
        value: "b",
      })
        .expect(Locator.text("brick.action"))
        .toExist();
      s.click(HtmlLocator.role("button", { name: "Hide details" }))
        .expect(Locator.text("brick.action"))
        .toBeAbsent();
    }));

  it("nests spans whose parent is missing as roots, and keeps the spans of a cycle", () => {
    const orphan = waterfallItems(
      [
        { ...trace.spans[1]!, parentSpanId: "gone" },
        { ...trace.spans[0]!, spanId: "x", parentSpanId: "y" },
        { ...trace.spans[0]!, spanId: "y", parentSpanId: "x" },
      ],
      1000,
      2000,
    );
    expect(orphan.map((item) => item.value)).toEqual(["b", "x"]);
    expect(flattenItems(orphan).map((item) => item.value)).toEqual([
      "b",
      "x",
      "y",
    ]);
  });

  it("keeps a span that is its own parent", () => {
    const items = waterfallItems(
      [{ ...trace.spans[0]!, spanId: "s", parentSpanId: "s" }],
      1000,
      2000,
    );
    expect(items.map((item) => item.value)).toEqual(["s"]);
  });
});
