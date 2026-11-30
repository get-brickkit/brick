import { describe, expect, it } from "bun:test";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Story } from "@effect/ui/testing";
import { Effect, Stream } from "effect";
import {
  CopyText,
  DocsCopyButton,
  DocsCopyButtonMessage,
  WaitToReset,
} from "../dashboard/components/docs/DocsCopyButton";
import { readingStream } from "../dashboard/components/docs/DocsToc";
import { DocsTree } from "../dashboard/components/docs/DocsTree";
import type { TreeNode } from "../dashboard/docs-tree";

const folder = (name: string, page: string): TreeNode => ({
  type: "folder",
  name,
  children: [{ type: "page", name: page, url: `/${name}/${page}` }],
});

describe("DocsCopyButton", () => {
  it("restarts the wait on a later copy, so the earlier timer cannot cut the tick short", () => {
    const s = Story.start(DocsCopyButton, { text: "x" })
      .send(DocsCopyButtonMessage.ClickedCopy())
      .resolve(CopyText, DocsCopyButtonMessage.SucceededCopyText())
      .keepPending(WaitToReset)
      .send(DocsCopyButtonMessage.ClickedCopy())
      .resolve(CopyText, DocsCopyButtonMessage.SucceededCopyText());
    expect(
      s.pending.filter((p) => p.command.name === "WaitToReset"),
    ).toHaveLength(1);
  });
});

describe("DocsTree", () => {
  it("keeps a folder's open or closed choice with the folder when the docs change", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const s: any = yield* HtmlScene.make(DocsTree, {
            nodes: [folder("a", "one"), folder("b", "two")],
            current: [],
          } as never);
          s.click(HtmlLocator.role("button", { name: "Expand b" }));
          // A page is added above both folders.
          s.props({
            nodes: [
              { type: "page", name: "New", url: "/new" },
              folder("a", "one"),
              folder("b", "two"),
            ],
            current: [],
          });
          s.expect(
            HtmlLocator.role("button", { name: "Collapse b" }),
          ).toExist();
          s.expect(HtmlLocator.role("button", { name: "Expand a" })).toExist();
        }),
      ),
    ));
});

describe("the table of contents' reading mark", () => {
  /** Runs `readingStream` against a window and document that scroll as the test says. */
  const reading = async (tops: Record<string, number>) => {
    const globals = globalThis as Record<string, unknown>;
    const saved = [
      "window",
      "document",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ].map(
      (name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const,
    );
    let frame: (() => void) | undefined;
    let onScroll: (() => void) | undefined;
    const define = (name: string, value: unknown) =>
      Object.defineProperty(globals, name, {
        value,
        configurable: true,
        writable: true,
      });
    define("window", {
      addEventListener: (_: string, listener: () => void) =>
        (onScroll = listener),
      removeEventListener: () => {},
    });
    define("document", {
      getElementById: (id: string) => ({
        getBoundingClientRect: () => ({ top: tops[id] }),
      }),
    });
    define(
      "requestAnimationFrame",
      (callback: () => void) => ((frame = callback), 1),
    );
    define("cancelAnimationFrame", () => {});
    const seen: (string | null)[] = [];
    const fiber = Effect.runFork(
      Stream.runForEach(readingStream(["a", "b", "c"]), (id) =>
        Effect.sync(() => void seen.push(id)),
      ),
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const scroll = async () => {
      onScroll?.();
      frame?.();
      await settle();
    };
    await settle();
    // The first frame, which reads where the page starts.
    frame?.();
    await settle();
    return {
      seen,
      scroll,
      stop: async () => {
        await Effect.runPromise(Effect.sync(() => fiber.interruptUnsafe()));
        for (const [name, descriptor] of saved)
          if (descriptor) Object.defineProperty(globals, name, descriptor);
          else delete globals[name];
      },
    };
  };

  it("reports the heading being read on every scroll, so a clicked heading that never reaches the line is corrected", async () => {
    // The page ends before "c" can reach the reading line, so "b" stays the heading being read.
    const tops = { a: -500, b: 40, c: 300 };
    const toc = await reading(tops);
    try {
      expect(toc.seen).toEqual(["b"]);
      // The reader clicked "c" (the model now says "c"), and the page scrolled.
      await toc.scroll();
      expect(toc.seen).toEqual(["b", "b"]);
    } finally {
      await toc.stop();
    }
  });
});
