/*
 * "On this page": the open page's headings, with the one being read marked.
 * A click scrolls to the heading without leaving the page.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { docsHref } from "../../docs-link";
import { DocsHeading } from "../../schema";

/** A heading is "current" once its top has reached this far from the top of the window. */
const READING_LINE_PX = 120;

/** The heading nearest above the reading line: the first one while none has reached it. */
export function activeHeading(
  ids: ReadonlyArray<string>,
  topOf: (id: string) => number | undefined,
): string | null {
  let current = ids[0] ?? null;
  for (const id of ids) {
    const top = topOf(id);
    if (top !== undefined && top <= READING_LINE_PX) current = id;
  }
  return current;
}

/** The active heading as the page scrolls, one answer per frame at most; the update drops a repeat, so a click's mark is corrected too. */
export const readingStream = (
  ids: ReadonlyArray<string>,
): Stream.Stream<string | null> =>
  Stream.callback<string | null>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let frame = 0;
        const update = () => {
          frame = 0;
          Queue.offerUnsafe(
            queue,
            activeHeading(
              ids,
              (id) => document.getElementById(id)?.getBoundingClientRect().top,
            ),
          );
        };
        const onScroll = () => {
          if (frame === 0) frame = requestAnimationFrame(update);
        };
        window.addEventListener("scroll", onScroll, { passive: true });
        // The page's headings are in the document by the next frame.
        frame = requestAnimationFrame(update);
        return () => {
          window.removeEventListener("scroll", onScroll);
          if (frame !== 0) cancelAnimationFrame(frame);
        };
      }),
      (stop) => Effect.sync(stop),
    ),
  );

export const DocsTocMessage = UiSchema.TaggedEnum({
  ChangedReading: { id: Schema.NullOr(Schema.String) },
  ClickedHeading: { id: Schema.String },
});

const ScrollToHeading = Command.make(
  "ScrollToHeading",
  { args: { id: Schema.String } },
  ({ id }) =>
    Effect.sync(() =>
      document.getElementById(id)?.scrollIntoView({ block: "start" }),
    ).pipe(Effect.as(Component.noop)),
);

export const DocsToc = Html.component({
  name: "DocsToc",
  props: Schema.Struct({
    slugs: Schema.Array(Schema.String),
    headings: Schema.Array(DocsHeading),
  }),
  model: Schema.Struct({ reading: Schema.NullOr(Schema.String) }),
  message: DocsTocMessage,
  restore: false,
}).make({
  init: () => ({ reading: null }),
  update: ($, message) =>
    DocsTocMessage.match(message, {
      ChangedReading: ({ id }) =>
        id === $.model.reading ? $.model : $.evolve({ reading: id }),
      ClickedHeading: ({ id }) =>
        $.evolve({ reading: id }).run(ScrollToHeading.make({ id })),
    }),
  subscriptions: ({ props }) =>
    props.headings.length === 0
      ? []
      : [
          Subscription.make(
            "docs-reading",
            props.headings.map((heading) => heading.url.slice(1)).join("\n"),
            (joined) =>
              readingStream(joined.split("\n")).pipe(
                Stream.map((id) => DocsTocMessage.ChangedReading({ id })),
              ),
          ),
        ],
  view: (h, model) => {
    const { headings, slugs } = h.props;
    if (headings.length === 0) return h.div.class("hidden");
    const reading = model.reading ?? headings[0]?.url.slice(1);
    return h.nav
      .attr("aria-label", "On this page")
      .class("flex flex-col gap-0.5 text-sm")
      .children(
        h.div
          .class(
            "mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase",
          )
          .children("On this page"),
        headings.map((heading) => {
          const id = heading.url.slice(1);
          return h.a
            .key(heading.url)
            .attr("href", docsHref(slugs, id))
            .attr("aria-current", id === reading ? "location" : undefined)
            .attr(
              "style",
              `padding-left:${Math.max(heading.depth - 2, 0) * 12 + 8}px`,
            )
            .class(
              "rounded-md py-1 pr-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=location]:font-medium aria-[current=location]:text-foreground",
            )
            .on("click", DocsTocMessage.ClickedHeading({ id }), {
              preventDefault: true,
            })
            .children(heading.title);
        }),
      );
  },
});
