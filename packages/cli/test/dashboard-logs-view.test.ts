import { describe, expect, it } from "bun:test";
import { Component } from "@effect/ui";
import { Effect } from "effect";
import { Story } from "@effect/ui/testing";
import {
  CopyLine,
  LogRow,
  LogRowEvents,
  LogRowMessage,
  WaitBeforeResettingCopied,
} from "../dashboard/components/log-row";
import {
  LogsView,
  LogsViewMessage,
  PersistLogPrefs,
} from "../dashboard/views/logs";

const entry = {
  id: "t1:s1:0",
  timeMs: 1000,
  level: "info" as const,
  message: "hello",
  traceId: "2ef0d1aabbcc",
  span: "action users.create",
  route: "/api/users",
};

describe("LogsView", () => {
  const start = () => Story.start(LogsView, {});
  /** Settles the write of the choices a step started, which has nothing to report. */
  const saved = (story: ReturnType<typeof start>) =>
    story.resolve(PersistLogPrefs, Component.noop);

  it("starts showing every level and the first page", () => {
    const { model } = start();
    expect(model.levels).toEqual(["debug", "info", "warn", "error"]);
    expect(model.since).toBe("all");
    expect(model.limit).toBe(150);
    expect(model.frozen).toBeNull();
  });

  it("starts the list again from the first page after a new search", () => {
    const s = start()
      .send(LogsViewMessage.ClickedShowMore())
      .send(LogsViewMessage.UpdatedQuery({ query: "needle" }));
    expect(s.model.query).toBe("needle");
    expect(s.model.limit).toBe(150);
  });

  it("clears the search with Escape or its button", () => {
    const typed = start().send(
      LogsViewMessage.UpdatedQuery({ query: "needle" }),
    );
    expect(
      typed.send(LogsViewMessage.PressedEscapeInSearch()).model.query,
    ).toBe("");
    expect(
      start()
        .send(LogsViewMessage.UpdatedQuery({ query: "needle" }))
        .send(LogsViewMessage.ClickedClearSearch()).model.query,
    ).toBe("");
  });

  it("adds a page of lines for each Show more", () => {
    const s = start()
      .send(LogsViewMessage.ClickedShowMore())
      .send(LogsViewMessage.ClickedShowMore());
    expect(s.model.limit).toBe(450);
  });

  it("keeps levels in order and remembers the choice", () => {
    const s = start().send(
      LogsViewMessage.ToggledLevels({ levels: ["error", "info", "nonsense"] }),
    );
    expect(s.model.levels).toEqual(["info", "error"]);
    expect(s.pending[0]?.command.args).toEqual({
      levels: ["info", "error"],
      since: "all",
    });
    saved(s);
  });

  it("ignores a range it does not offer", () => {
    const s = start().send(LogsViewMessage.PickedSince({ since: "2d" }));
    expect(s.model.since).toBe("all");
    expect(s.pending).toHaveLength(0);
  });

  it("restores everything with Clear search and filters", () => {
    const s = saved(
      start()
        .send(LogsViewMessage.UpdatedQuery({ query: "needle" }))
        .send(LogsViewMessage.ToggledLevels({ levels: ["error"] })),
    ).send(LogsViewMessage.ClickedClearFilters());
    expect(s.model.query).toBe("");
    expect(s.model.levels).toEqual(["debug", "info", "warn", "error"]);
    expect(s.model.since).toBe("all");
  });

  it("filters to one request from a row's request", () => {
    const s = start()
      .send(LogsViewMessage.UpdatedQuery({ query: "needle" }))
      .send(
        LogsViewMessage.RequestedRequestFilterLogRow({
          traceId: entry.traceId,
        }),
      );
    expect(s.model.query).toBe("needle trace:2ef0d1aa");
  });

  it("follows the clock only while a range is in force and the list moves", () => {
    expect(start().subscriptions).toEqual([]);
    const ranged = saved(
      start().send(LogsViewMessage.PickedSince({ since: "5m" })),
    );
    expect(ranged.subscriptions).toEqual(['clock:"5m"']);
    expect(ranged.send(LogsViewMessage.Ticked({ now: 42 })).model.now).toBe(42);
  });
});

describe("LogRow", () => {
  const start = () => Story.start(LogRow, { entry, terms: [] });

  it("folds and unfolds a long message", () => {
    const opened = start().send(LogRowMessage.ClickedFold());
    expect(opened.model.open).toBe(true);
    expect(opened.send(LogRowMessage.ClickedFold()).model.open).toBe(false);
  });

  it("copies the message, shows it for a moment, then goes back", () => {
    const copying = start().send(LogRowMessage.ClickedCopy());
    expect(copying.pending[0]?.command.args).toEqual({ text: "hello" });
    const copied = copying.resolve(CopyLine, LogRowMessage.CompletedCopyLine());
    expect(copied.model.copied).toBe(true);
    copied
      .expectExact(WaitBeforeResettingCopied)
      .resolve(
        WaitBeforeResettingCopied,
        LogRowMessage.CompletedWaitBeforeResettingCopied(),
      );
    expect(copied.model.copied).toBe(false);
  });

  it("asks its parent for only the lines of its request", () => {
    start()
      .send(LogRowMessage.ClickedOnlyRequest())
      .emitted(LogRowEvents.RequestedRequestFilter({ traceId: entry.traceId }));
  });

  it("restarts the tick's timer on a later copy, so the earlier one cannot cut it short", () => {
    const s = start()
      .send(LogRowMessage.ClickedCopy())
      .resolve(CopyLine, LogRowMessage.CompletedCopyLine())
      .keepPending(WaitBeforeResettingCopied)
      .send(LogRowMessage.ClickedCopy())
      .resolve(CopyLine, LogRowMessage.CompletedCopyLine());
    expect(
      s.pending.filter((p) => p.command.name === "WaitBeforeResettingCopied"),
    ).toHaveLength(1);
  });
});

describe("CopyLine", () => {
  const withClipboard = async (clipboard: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard },
      configurable: true,
    });
    try {
      return await Effect.runPromise(
        CopyLine.make({ text: "hi" }).effect as never,
      );
    } finally {
      if (original) Object.defineProperty(globalThis, "navigator", original);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  };

  it("reports a copy once the clipboard took the text", async () => {
    expect(await withClipboard({ writeText: async () => {} })).toEqual(
      LogRowMessage.CompletedCopyLine(),
    );
  });

  it("does not report a copy the clipboard refused", async () => {
    const refused = await withClipboard({
      writeText: () => Promise.reject(new Error("denied")),
    });
    expect(refused).not.toEqual(LogRowMessage.CompletedCopyLine());
  });

  it("does not report a copy when there is no clipboard", async () => {
    expect(await withClipboard(undefined)).not.toEqual(
      LogRowMessage.CompletedCopyLine(),
    );
  });
});
