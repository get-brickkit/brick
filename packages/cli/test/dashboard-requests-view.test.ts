import { describe, expect, it } from "bun:test";
import { Story } from "@effect/ui/testing";
import { DashboardProvider } from "../dashboard/dashboard-provider";
import {
  PersistRange,
  RequestLogMessage,
  RequestLogNoDeps,
} from "../dashboard/components/request-log";
import {
  RequestDrawerEvents,
  RequestDrawerMessage,
  RequestDrawerNoDeps,
} from "../dashboard/components/request-drawer";
import type { TraceSummary } from "../src/dashboard-protocol";
import { initialState } from "../dashboard/state";

const props = {
  theme: "dark" as const,
  production: false,
  historyDays: 30,
  activity: "0:undefined:undefined",
};

const start = (over: Partial<typeof props> = {}) =>
  Story.start(RequestLogNoDeps, { ...props, ...over }).shared(
    DashboardProvider,
    initialState,
  );

type Cursor = ReturnType<typeof start>;

/** The stored queries are asked, and left waiting: this is about `update`. */
const waiting = (s: Cursor) =>
  s
    .keepPending("rows")
    .keepPending("facets")
    .keepPending("volume")
    .keepPending("summary");

describe("RequestLog", () => {
  it("asks history again a moment after the app's activity changes, once per change", () => {
    const s = start().send(RequestLogMessage.PickedRange({ choice: "7d" }));
    s.keepPending(PersistRange);
    waiting(s);
    expect(s.model.choice).toBe("7d");
    expect(s.subscriptions).toEqual(["now"]);
    s.props({ ...props, activity: "1:a:ok" });
    expect(s.subscriptions).toEqual(["now", 'catch-up:"1:a:ok"']);
    const rev = s.model.rev;
    s.send(RequestLogMessage.CaughtUp({ activity: "1:a:ok", now: 99 }));
    waiting(s);
    expect(s.model.rev).toBe(rev + 1);
    expect(s.model.anchor).toBe(99);
    // Caught up: nothing more to wait for until the activity changes again.
    expect(s.subscriptions).toEqual(["now"]);
  });

  it("moves a stored window to the present on refresh, and keeps a chosen one", () => {
    const s = start().send(RequestLogMessage.PickedRange({ choice: "24h" }));
    s.keepPending(PersistRange);
    waiting(s);
    s.send(RequestLogMessage.Ticked({ now: 5000 }));
    s.send(RequestLogMessage.ClickedRefresh());
    waiting(s);
    expect(s.model.anchor).toBe(5000);
    s.send(RequestLogMessage.BrushedTimeline({ from: 10, to: 20 }));
    waiting(s);
    expect(s.model.custom).toEqual({ from: 10, to: 20 });
  });

  it("starts live and only ticks while nothing is stored", () => {
    const s = start();
    expect(s.model.choice).toBe("live");
    expect(s.subscriptions).toEqual(["now"]);
  });

  it("follows live requests with no stored queries when history is off", () => {
    const s = start({ historyDays: 0 }).send(
      RequestLogMessage.PickedRange({ choice: "7d" }),
    );
    // A range is chosen but there is nothing to look back at: still live.
    expect(s.model.choice).toBe("7d");
    expect(s.subscriptions).toEqual(["now"]);
  });

  it("keeps what is typed and the filters button", () => {
    const s = start({ historyDays: 30 })
      .send(RequestLogMessage.UpdatedSearch({ text: "orders" }))
      .send(RequestLogMessage.ClickedFiltersButton());
    expect(s.model.typed).toBe("orders");
    expect(s.model.showFilters).toBe(true);
    // Live: no catch-up, whatever the activity.
    expect(s.props({ ...props, activity: "1:a:ok" }).subscriptions).toEqual([
      "now",
    ]);
  });
});

describe("RequestDrawer", () => {
  const trace: TraceSummary = {
    traceId: "t1",
    name: "GET /api/pages",
    method: "GET",
    route: "/api/pages",
    path: "/api/pages",
    httpStatus: 200,
    generation: 1,
    startMs: 1000,
    endMs: 1010,
    durationMs: 10,
    status: "ok",
    truncated: false,
    spans: [],
  };
  const drawer = () =>
    Story.start(RequestDrawerNoDeps, {
      traceId: "t1",
      live: trace,
      lookBack: true,
      now: 2000,
      className: "",
      theme: "dark",
      production: false,
    });

  it("asks its parent to close on Escape and on the close button", () => {
    const s = drawer()
      .send(RequestDrawerMessage.PressedEscape())
      .emitted(RequestDrawerEvents.RequestedClose())
      .send(RequestDrawerMessage.ClickedClose())
      .emitted(RequestDrawerEvents.RequestedClose());
    expect(s.subscriptions).toEqual(['@effect/ui/html/document:"keydown"']);
  });

  it("shows a copied notice for a moment", () => {
    const s = drawer();
    expect(s.subscriptions).not.toContain('copied-notice:"report"');
    s.send(RequestDrawerMessage.ClickedCopyTraceId());
    expect(s.model.copied).toBe("traceId");
    expect(s.subscriptions).toContain('copied-notice:"traceId"');
  });
});
