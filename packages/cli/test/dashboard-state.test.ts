import { beforeEach, describe, expect, it } from "bun:test";
import { Option } from "effect";
import {
  AppRoute,
  pathOf,
  readableHash,
  viewHref,
  viewOf,
} from "../dashboard/routes";
import { initialState, reduce } from "../dashboard/state";
import { hashHref } from "../src/dashboard-protocol";
import { apiHref } from "../dashboard/api-operations";
import { contextRoute, pageHref } from "../dashboard/extension-registry";
import { splitAnchor } from "../dashboard/docs-link";

// The Router strips the `#` of the address and parses what follows.
const parse = (hash: string) =>
  Option.getOrThrow(AppRoute.parse(hash.replace(/^#/, "") || "/"));

// Other test files mount components under a Router, which sets the union's base.
beforeEach(() => AppRoute.setBase(""));

describe("AppRoute", () => {
  it("reads a view and a selected request", () => {
    expect(parse("#/requests")._tag).toBe("Requests");
    const route = parse("#/requests/abc%20123");
    expect(route._tag).toBe("Request");
    expect(route.params).toEqual({ traceId: "abc 123" });
    expect(hashHref(["requests", "abc 123"])).toBe("#/requests/abc%20123");
  });

  it("knows every built-in view", () => {
    for (const view of [
      "requests",
      "logs",
      "overview",
      "apis",
      "docs",
      "workflows",
      "schedules",
      "errors",
      "reloads",
    ] as const)
      expect(viewOf(parse(`#/${view}`))).toBe(view);
  });

  it("falls back to requests for an address that is not a view", () => {
    // Old links, and anything else a page might put in the address.
    expect(viewOf(parse(""))).toBe("requests");
    expect(parse("#/analytics")._tag).toBe("NotFound");
    expect(viewOf(parse("#/analytics"))).toBe("requests");
    expect(viewOf(parse("#tag/pages/POST/api/pages/echo"))).toBe("requests");
  });

  it("keeps the whole path of a docs page", () => {
    expect(parse("#/docs")._tag).toBe("Docs");
    expect(pathOf(parse("#/docs/guides/add-a-tool"))).toEqual([
      "guides",
      "add-a-tool",
    ]);
  });

  it("starts from an address that is not valid encoding, as the router needs", () => {
    // The router dies on an initial address its routes do not parse.
    expect(AppRoute.parse("/docs/100%/done")._tag).toBe("None");
    const route = parse(readableHash("#/docs/100%/done"));
    expect(route._tag).toBe("DocsPath");
    expect(pathOf(route)).toEqual(["100%", "done"]);
    expect(readableHash("#/docs/guide")).toBe("#/docs/guide");
    expect(viewOf(parse(readableHash("#/requests/%E0%A4")))).toBe("requests");
  });

  it("gives an extension a docs page's heading as the anchor, not in the path", () => {
    expect(contextRoute(parse("#/docs/guide/setup%23install"))).toEqual({
      view: "docs",
      path: ["guide", "setup"],
      anchor: "install",
    });
    expect(contextRoute(parse("#/docs/guide/setup"))).toEqual({
      view: "docs",
      path: ["guide", "setup"],
    });
  });

  it("keeps the whole path of an API operation", () => {
    expect(pathOf(parse("#/apis/pages-api/patch/api/page/%7Bid%7D"))).toEqual([
      "pages-api",
      "patch",
      "api",
      "page",
      "{id}",
    ]);
  });

  it("routes #/x/<id>/… to an extension page", () => {
    const page = parse("#/x/queues");
    expect(page._tag).toBe("Extension");
    expect(page.params).toEqual({ page: "queues" });
    const deep = parse("#/x/queues/a%20b/c");
    expect(deep._tag).toBe("ExtensionPath");
    expect(deep.params).toEqual({ page: "queues", "*": "a b/c" });
    expect(pathOf(deep)).toEqual(["a b", "c"]);
  });

  it("reads back what the link builders write", () => {
    expect(parse(pageHref("my page")).params).toEqual({ page: "my page" });
    expect(pathOf(parse(apiHref("pages api", "get", "/a/{id}")))).toEqual([
      "pages api",
      "get",
      "a",
      "{id}",
    ]);
  });

  it("prints a view's address", () => {
    expect(viewHref("logs")).toMatch(/\/logs$/);
  });
});

describe("a docs heading in the address", () => {
  it("splits the anchor from the page's slugs", () => {
    const route = parse("#/docs/guides/setup%23install");
    expect(splitAnchor(pathOf(route))).toEqual({
      slugs: ["guides", "setup"],
      anchor: "install",
    });
    expect(splitAnchor(["guides", "setup"])).toEqual({
      slugs: ["guides", "setup"],
      anchor: undefined,
    });
  });
});

describe("the live state", () => {
  const trace = (traceId: string, status: "running" | "ok" = "ok") => ({
    traceId,
    name: "GET /a",
    generation: 1,
    startMs: 1,
    status,
    truncated: false,
    spans: [],
  });

  it("starts empty and is replaced by a snapshot", () => {
    expect(initialState.loaded).toBe(false);
    const state = reduce(initialState, {
      type: "snapshot",
      snapshot: {
        traces: [trace("a")],
        failures: [],
        reloads: [],
        architecture: null,
        api: null,
        docs: null,
        inspector: true,
        canRestart: true,
        historyDays: 3,
        mode: "production",
        hiddenViews: ["apis"],
        extension: null,
      },
    });
    expect(state).toMatchObject({
      loaded: true,
      mode: "production",
      inspectorSeen: true,
      historyDays: 3,
    });
  });

  it("replaces a request it already holds and puts a new one first", () => {
    let state = reduce(initialState, {
      type: "trace",
      trace: trace("a", "running"),
    });
    state = reduce(state, { type: "trace", trace: trace("b") });
    state = reduce(state, { type: "trace", trace: trace("a") });
    expect(state.traces.map((item) => [item.traceId, item.status])).toEqual([
      ["b", "ok"],
      ["a", "ok"],
    ]);
  });

  it("remembers that the inspector ran, though it stops while the app restarts", () => {
    let state = reduce(initialState, { type: "inspector", inspector: true });
    state = reduce(state, { type: "inspector", inspector: false });
    expect(state.inspector).toBe(false);
    expect(state.inspectorSeen).toBe(true);
  });

  it("follows the connection", () => {
    expect(
      reduce(initialState, { type: "connection", connected: true }).connected,
    ).toBe(true);
  });
});
