/*
 * The body of one docs page: its compiled MDX, run and drawn with the
 * dashboard's components and the project's own. It also brings the page to
 * the heading the address names.
 */
import { Component, Mount } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { drawPage } from "../../docs-runtime";
import { DocsComponentsSchema } from "../../queries/DocsComponents";
import { DocsHeading } from "../../schema";
import { builtinComponents } from "./docs-components";

/**
 * When to look for the heading again after the page is drawn: the router
 * scrolls to the top once a navigation settles, and images above the heading
 * move it as they load.
 */
export const REVEAL_AFTER_MS = [30, 200, 600] as const;

const RevealHeading = Mount.make(
  "RevealHeading",
  { args: { page: Schema.String, anchor: Schema.NullOr(Schema.String) } },
  (_node: HTMLElement, _args, changes) =>
    Stream.runForEach(changes, ({ anchor }) =>
      anchor === null
        ? Effect.void
        : Effect.forEach(
            REVEAL_AFTER_MS,
            (delay) =>
              Effect.sleep(delay).pipe(
                Effect.andThen(
                  Effect.sync(() =>
                    document
                      .getElementById(anchor)
                      ?.scrollIntoView({ block: "start" }),
                  ),
                ),
              ),
            { discard: true },
          ),
    ).pipe(Effect.as(Component.noop)),
);

export const DocsContent = Html.component({
  name: "DocsContent",
  props: Schema.Struct({
    /** The page's file, which tells one page from the next. */
    path: Schema.String,
    slugs: Schema.Array(Schema.String),
    code: Schema.String,
    headings: Schema.Array(DocsHeading),
    /** The project's own components, merged over the dashboard's. */
    components: DocsComponentsSchema,
    /** The heading the address names. */
    anchor: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
  restore: false,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { path, slugs, code, headings, components, anchor } = h.props;
    return h.div
      .class("docs-prose")
      .onMount(RevealHeading({ page: path, anchor }))
      .children(
        // The page is drawn with this `h`, so its messages are none; the
        // tree is built from data, which the types of `View` cannot follow.
        drawPage(
          h,
          code,
          { ...builtinComponents, ...components },
          { slugs, headings },
        ) as never,
      );
  },
});
