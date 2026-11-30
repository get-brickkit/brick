import { describe, expect, it } from "bun:test";
import { listensTo, routeRows } from "../dashboard/views/overview";
import type { TraceSummary } from "../src/dashboard-protocol";

const request = (
  traceId: string,
  route: string,
  status: TraceSummary["status"],
  method = "GET",
): TraceSummary => ({
  traceId,
  name: `${method} ${route}`,
  method,
  route,
  generation: 1,
  startMs: 0,
  status,
  truncated: false,
  spans: [],
});

describe("routeRows", () => {
  const services = [
    {
      name: "pages",
      options: {},
      hasDatabase: false,
      actions: [
        { name: "list", method: "GET", path: "/api/pages" },
        { name: "internal" },
      ],
    },
    {
      name: "orders",
      options: {},
      hasDatabase: false,
      actions: [
        {
          name: "create",
          method: "POST",
          path: "/api/orders",
          plugin: "billing",
        },
      ],
    },
  ] as unknown as Parameters<typeof routeRows>[0];

  it("lists each HTTP action, labelled with its plugin, and skips the rest", () => {
    expect(routeRows(services, []).map((row) => [row.key, row.action])).toEqual(
      [
        ["GET /api/pages", "pages.list"],
        ["POST /api/orders", "orders.create · billing"],
      ],
    );
  });

  it("counts the recent requests of a route and those that failed", () => {
    const rows = routeRows(services, [
      request("a", "/api/pages", "ok"),
      request("b", "/api/pages", "error"),
      request("c", "/api/orders", "ok", "GET"),
    ]);
    expect(rows[0]).toMatchObject({ requests: 2, failures: 1 });
    // A GET of the orders route is not the POST action.
    expect(rows[1]).toMatchObject({ requests: 0, failures: 0 });
  });
});

describe("listensTo", () => {
  it("matches an exact name or a prefix pattern", () => {
    expect(listensTo("page.created", "page.created")).toBe(true);
    expect(listensTo("page.created", "page.deleted")).toBe(false);
    expect(listensTo("page.*", "page.deleted")).toBe(true);
    expect(listensTo("page.*", "order.created")).toBe(false);
  });
});
