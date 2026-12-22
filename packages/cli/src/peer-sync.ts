import type * as Brick from "@brickkit/core";
import {
  HISTORY_SYNC_PAGE_SIZE,
  historyUrl,
  type HistorySync,
  type PeerSyncStatus,
} from "./dashboard-protocol";
import type { DevHistory } from "./dev-history";

const DAY_MS = 86_400_000;
/** How long one request to a peer may take. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface PeerSync {
  /** Each peer's last copy, or why it is failing. */
  status(): PeerSyncStatus[];
  /** Run a copy now (and wait for it); the timer runs them on its own. */
  run(): Promise<void>;
  stop(): void;
}

/**
 * Copy each peer's history into this one's, now and every `everyMs`: ask the
 * peer's dashboard for its own requests after the cursor kept for it, a page
 * at a time, with the peer's token. A peer that fails is skipped and caught up
 * on the next run, from where its cursor stopped.
 */
export function startPeerSync(options: {
  peers: readonly Brick.DashboardPeer[];
  history: DevHistory;
  everyMs: number;
  /** Told each peer's status whenever one changes. */
  onChange?: (status: PeerSyncStatus[]) => void;
  now?: () => number;
}): PeerSync {
  const { peers, history, everyMs } = options;
  const now = options.now ?? Date.now;
  const statuses = new Map<string, PeerSyncStatus>(
    peers.map((peer) => [peer.name, { name: peer.name }]),
  );
  let stopped = false;
  const status = () => [...statuses.values()];
  const changed = () => options.onChange?.(status());
  let running: Promise<void> | undefined;

  async function copy(peer: Brick.DashboardPeer): Promise<void> {
    // Not before what this history keeps anyway.
    const oldest = { ms: now() - history.days * DAY_MS, id: "" };
    const kept = history.peerCursor(peer.name);
    let cursor = kept && kept.ms > oldest.ms ? kept : oldest;
    while (!stopped) {
      const params = new URLSearchParams({
        after: String(cursor.ms),
        afterId: cursor.id,
      });
      const response = await fetch(`${peer.url}${historyUrl("sync", params)}`, {
        headers: { authorization: `Bearer ${peer.token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404)
        throw new Error(
          "It answered 404: it probably runs an older Brick without history sync.",
        );
      if (!response.ok) throw new Error(`It answered ${response.status}.`);
      const { traces } = (await response.json()) as Partial<HistorySync>;
      if (!Array.isArray(traces))
        throw new Error("It answered something other than requests.");
      const last = traces.at(-1);
      if (!last || stopped) return;
      cursor = { ms: last.endMs ?? last.startMs, id: last.traceId };
      history.copyTraces(peer.name, traces, cursor);
      if (traces.length < HISTORY_SYNC_PAGE_SIZE) return;
    }
  }

  async function runAll(): Promise<void> {
    for (const peer of peers) {
      if (stopped) return;
      const previous = statuses.get(peer.name);
      try {
        await copy(peer);
        statuses.set(peer.name, { name: peer.name, syncedMs: now() });
        changed();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        statuses.set(peer.name, {
          name: peer.name,
          ...(previous?.syncedMs !== undefined
            ? { syncedMs: previous.syncedMs }
            : {}),
          error: `Could not copy from ${peer.name}: ${reason}`,
          failingSinceMs: previous?.failingSinceMs ?? now(),
        });
        changed();
      }
    }
  }

  // One run at a time: a slow peer delays the next, it does not overlap it.
  const run = () => (running ??= runAll().finally(() => (running = undefined)));
  changed();
  void run();
  const timer = setInterval(() => void run(), everyMs);
  timer.unref?.();

  return {
    status,
    run,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
