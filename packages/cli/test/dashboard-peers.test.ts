import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevDashboard, type DevDashboard } from "../src/dev-dashboard";
import { openHistory, type DevHistory } from "../src/dev-history";
import { DevTelemetryStore } from "../src/dev-telemetry-store";
import { startPeerSync, type PeerSync } from "../src/peer-sync";
import { openDashboard } from "../src/dashboard-host";
import { waitFor } from "./helpers";
import {
  HISTORY_SYNC_PAGE_SIZE,
  type TraceSummary,
} from "../src/dashboard-protocol";
import { decodeHistoryQuery, matches, toRow } from "../src/dashboard-query";

const token = "india-token-0123456789";
const started = Date.now() - 60_000;

const trace = (
  traceId: string,
  offset: number,
  durationMs = 10,
): TraceSummary => ({
  traceId,
  name: "GET /x",
  method: "GET",
  route: "/x",
  generation: 1,
  startMs: started + offset,
  endMs: started + offset + durationMs,
  durationMs,
  status: "ok",
  httpStatus: 200,
  truncated: false,
  spans: [
    {
      spanId: "s",
      name: "GET /x",
      startMs: started + offset,
      endMs: started + offset + durationMs,
      status: "ok",
      attributes: {},
      events: [
        {
          name: "log",
          timeMs: started + offset,
          attributes: { "log.message": traceId },
        },
      ],
    },
  ],
});

const window = (extra = "") =>
  decodeHistoryQuery(
    new URLSearchParams(`from=${started - 1}&to=${Date.now()}${extra}`),
  );

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanup.reverse()) done();
  cleanup = [];
});

async function history(instance?: string): Promise<DevHistory> {
  const directory = mkdtempSync(join(tmpdir(), "brick-peers-"));
  const opened = (await openHistory({
    directory,
    days: 30,
    ...(instance ? { instance, copiesPeers: true } : {}),
  }))!;
  cleanup.push(() => {
    opened.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return opened;
}

describe("a history that copies its peers'", () => {
  it("tags, filters, counts and exports every instance's requests as one", async () => {
    const us = await history("us");
    us.saveTrace(trace("u1", 0, 10));
    us.saveTrace(trace("u2", 2, 30));
    us.copyTraces("india", [trace("i1", 1, 20), trace("u1", 5, 99)], {
      ms: 0,
      id: "",
    });

    // A trace id it already has keeps its own copy.
    expect(us.trace("u1")).toMatchObject({ durationMs: 10, instance: "us" });
    expect(
      us.traces(window()).traces.map((row) => [row.traceId, row.instance]),
    ).toEqual([
      ["u2", "us"],
      ["i1", "india"],
      ["u1", "us"],
    ]);
    expect(
      us.traces(window("&instance=india")).traces.map((row) => row.traceId),
    ).toEqual(["i1"]);
    expect(us.facets(window("&instance=india")).instance).toEqual([
      { value: "us", count: 2 },
      { value: "india", count: 1 },
    ]);
    // Percentiles over every instance's requests, not an estimate.
    expect(us.summary(window())).toMatchObject({ total: 3, medianMs: 20 });
    expect(us.exportCsv(window()).split("\n")[1]).toStartWith("us,");
    expect(us.trace("i1")?.spans[0]?.events[0]?.attributes["log.message"]).toBe(
      "i1",
    );
  });

  it("leaves rows untagged and the facet out when it copies no peer", async () => {
    const alone = await history();
    alone.saveTrace(trace("a", 0));
    expect(alone.traces(window()).traces[0]!.instance).toBeUndefined();
    expect(alone.facets(window()).instance).toBeUndefined();
  });

  it("keeps copied rows tagged after peers are removed, until they are pruned", async () => {
    const directory = mkdtempSync(join(tmpdir(), "brick-peers-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const before = (await openHistory({
      directory,
      days: 30,
      instance: "us",
    }))!;
    before.saveTrace(trace("u1", 0));
    before.copyTraces("india", [trace("i1", 1)], { ms: 0, id: "" });
    before.close();
    const after = (await openHistory({ directory, days: 30, instance: "us" }))!;
    cleanup.push(() => after.close());
    expect(
      after.traces(window()).traces.map((row) => [row.traceId, row.instance]),
    ).toEqual([
      ["i1", "india"],
      ["u1", "us"],
    ]);
  });

  it("does not hide live rows, which carry no instance, behind the instance filter", () => {
    expect(matches(toRow(trace("live", 0)), { instances: ["india"] })).toBe(
      true,
    );
    expect(
      matches(
        { ...toRow(trace("copied", 0)), instance: "us" },
        { instances: ["india"] },
      ),
    ).toBe(false);
  });

  it("passes on only its own finished requests, oldest first, after a cursor", async () => {
    const india = await history("india");
    india.saveTrace(trace("b", 5));
    india.saveTrace(trace("a", 5));
    india.saveTrace(trace("c", 9));
    india.copyTraces("us", [trace("copied", 1)], { ms: 0, id: "" });
    const all = india.syncTraces({ ms: 0, id: "" }, 10, Date.now());
    expect(all.map((row) => row.traceId)).toEqual(["a", "b", "c"]);
    expect(all[0]!.spans).toHaveLength(1);
    // The cursor carries the id, so two requests that ended together are not skipped.
    const first = all[0]!;
    expect(
      india
        .syncTraces({ ms: first.endMs!, id: first.traceId }, 10, Date.now())
        .map((row) => row.traceId),
    ).toEqual(["b", "c"]);
    // A request that only just finished waits for the next copy.
    expect(india.syncTraces({ ms: 0, id: "" }, 10, started + 10)).toHaveLength(
      0,
    );
  });
});

describe("copying a peer's history", () => {
  async function peer(auth = true) {
    const peerHistory = await history("india");
    const dashboard: DevDashboard = await startDevDashboard({
      port: 0,
      store: new DevTelemetryStore(),
      history: peerHistory,
      mode: "production",
      ...(auth ? { host: "0.0.0.0", auth: { token: [token] } } : {}),
    });
    cleanup.push(() => dashboard.stop());
    return { peerHistory, url: `http://127.0.0.1:${dashboard.port}` };
  }

  async function sync(
    main: DevHistory,
    url: string,
    peerToken = token,
  ): Promise<PeerSync> {
    const running = startPeerSync({
      peers: [{ name: "india", url, token: peerToken }],
      history: main,
      everyMs: 3_600_000,
    });
    cleanup.push(() => running.stop());
    await running.run();
    return running;
  }

  it("copies every page with the peer's token, and only what is new the next time", async () => {
    const { peerHistory, url } = await peer();
    for (let index = 0; index < HISTORY_SYNC_PAGE_SIZE + 20; index++)
      peerHistory.saveTrace(trace(`i${index}`, index));
    const main = await history("us");
    const running = await sync(main, url);
    expect(main.summary(window("&instance=india")).total).toBe(
      HISTORY_SYNC_PAGE_SIZE + 20,
    );
    expect(running.status()).toEqual([
      { name: "india", syncedMs: expect.any(Number) },
    ]);

    peerHistory.saveTrace(trace("late", 2000));
    await running.run();
    expect(main.summary(window("&instance=india")).total).toBe(
      HISTORY_SYNC_PAGE_SIZE + 21,
    );
    expect(main.peerCursor("india")?.id).toBe("late");
  });

  it("leaves out what an older peer lists but this history does not", async () => {
    const { peerHistory, url } = await peer();
    peerHistory.saveTrace(trace("i1", 0));
    const main = await history("us");
    main.copyTraces(
      "india",
      [
        trace("i1", 0),
        { ...trace("job", 1), method: undefined, route: undefined },
        { ...trace("asset", 2), path: "/assets/app.js" },
      ],
      { ms: 0, id: "" },
    );
    expect(main.traces(window()).traces.map((row) => row.traceId)).toEqual([
      "i1",
    ]);
    await sync(main, url);
    expect(main.summary(window()).total).toBe(1);
  });

  it("says a peer that has no history route probably runs an older Brick", async () => {
    const old = Bun.serve({
      port: 0,
      fetch: () => new Response("", { status: 404 }),
    });
    cleanup.push(() => void old.stop(true));
    const main = await history("us");
    const running = await sync(main, `http://127.0.0.1:${old.port}`);
    expect(running.status()[0]!.error).toBe(
      "Could not copy from india: It answered 404: it probably runs an older Brick without history sync.",
    );
  });

  it("says why a peer fails and since when, and catches up once it answers", async () => {
    const { peerHistory, url } = await peer();
    peerHistory.saveTrace(trace("i1", 0));
    const main = await history("us");
    const refused = await sync(main, url, "wrong-token-0123456789");
    expect(refused.status()[0]).toMatchObject({
      name: "india",
      error: "Could not copy from india: It answered 401.",
      failingSinceMs: expect.any(Number),
    });
    const gone = await sync(main, "http://127.0.0.1:9");
    expect(gone.status()[0]!.error).toStartWith("Could not copy from india:");
    expect(main.summary(window()).total).toBe(0);

    const working = await sync(main, url);
    expect(working.status()[0]!.error).toBeUndefined();
    expect(main.summary(window()).total).toBe(1);
  });

  it("runs from the dashboard: its state says how the copy went, and its history has the peer's rows", async () => {
    const { peerHistory, url } = await peer();
    peerHistory.saveTrace(trace("i1", 0));
    const directory = mkdtempSync(join(tmpdir(), "brick-main-"));
    const main = (await openDashboard({
      directory,
      historyDays: 30,
      warn: () => {},
      port: 0,
      mode: "production",
      instance: "us",
      peers: [{ name: "india", url, token }],
      peerSyncMinutes: 60,
    }))!;
    cleanup.push(() => {
      main.stop();
      rmSync(directory, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${main.port}`;
    await waitFor(
      async () =>
        (await (await fetch(`${base}/api/state`)).json()).peers?.[0]?.syncedMs,
      5000,
      "the first copy",
    );
    const page = await (
      await fetch(
        `${base}/api/history/traces?from=${started - 1}&instance=india`,
      )
    ).json();
    expect(
      page.traces.map((row: TraceSummary) => [row.traceId, row.instance]),
    ).toEqual([["i1", "india"]]);
  });
});
