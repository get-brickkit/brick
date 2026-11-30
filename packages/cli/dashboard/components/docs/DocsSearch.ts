/*
 * Search over the docs' titles, headings and text. It asks the server once
 * typing pauses (the query's `debounce`), and lists the first few hits.
 */
import { Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Search } from "lucide";
import { docsHref } from "../../docs-link";
import { hitTarget } from "../../docs-tree";
import { icon } from "../../icons";
import { SearchDocs } from "../../queries/DocsSearch";
import { Input } from "../../ui";

/** How many hits the list shows. */
const MAX_HITS = 12;

export const DocsSearchMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  PressedEscape: {},
  ClickedHit: {},
});

const KIND = { page: "Page", heading: "Heading", text: "Text" } as const;

const DocsSearchNoDeps = Html.component({
  name: "DocsSearch",
  props: Schema.Struct({ revision: Schema.Number }),
  model: Schema.Struct({ query: Schema.String }),
  message: DocsSearchMessage,
  queries: {
    hits: {
      query: SearchDocs,
      debounce: "150 millis",
      args: ({ model, props }) =>
        model.query.trim() === ""
          ? undefined
          : { query: model.query.trim(), revision: props.revision },
    },
  },
  restore: false,
}).make({
  init: () => ({ query: "" }),
  update: ($, message) =>
    DocsSearchMessage.match(message, {
      UpdatedQuery: ({ value }) => $.evolve({ query: value }),
      PressedEscape: () => $.evolve({ query: "" }),
      ClickedHit: () => $.evolve({ query: "" }),
    }),
  view: (h, model) => {
    const result = h.queries.hits;
    const hits = Option.getOrUndefined(AsyncResult.value(result))?.slice(
      0,
      MAX_HITS,
    );
    const searching = model.query.trim() !== "";
    return h.div.class("relative").children(
      icon(
        h,
        Search,
        "pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground",
      ),
      Input(h)
        .attrs({
          type: "search",
          placeholder: "Search docs",
          "aria-label": "Search docs",
        })
        .class("pl-8")
        .value(model.query)
        .on("input", ({ value }) => DocsSearchMessage.UpdatedQuery({ value }))
        .on("keydown", ({ key }) =>
          key === "Escape" ? DocsSearchMessage.PressedEscape() : undefined,
        ),
      searching
        ? h.div
            .attr("role", "listbox")
            .attr("aria-label", "Search results")
            .class(
              "absolute inset-x-0 top-full z-20 mt-1 max-h-96 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md",
            )
            .children(
              hits === undefined
                ? h.div
                    .class(
                      "px-2 py-3 text-center text-xs text-muted-foreground",
                    )
                    .children(
                      AsyncResult.isFailure(result)
                        ? "Search failed"
                        : "Searching",
                    )
                : hits.length === 0
                  ? h.div
                      .class(
                        "px-2 py-3 text-center text-xs text-muted-foreground",
                      )
                      .children("No results")
                  : hits.map((hit) => {
                      const { slugs, anchor } = hitTarget(hit.url);
                      return h.a
                        .key(hit.id)
                        .attr("role", "option")
                        .attr("aria-selected", "false")
                        .attr("href", docsHref(slugs, anchor))
                        .class(
                          "flex flex-col rounded-md px-2 py-1.5 text-sm outline-none hover:bg-muted focus-visible:bg-muted",
                        )
                        .on("click", DocsSearchMessage.ClickedHit())
                        .children(
                          h.span
                            .class(
                              hit.type === "page" ? "font-medium" : "truncate",
                            )
                            .children(hit.content),
                          h.span
                            .class("truncate text-xs text-muted-foreground")
                            .children(`${KIND[hit.type]} · ${hit.url}`),
                        );
                    }),
            )
        : null,
    );
  },
});

/** The search with its query provided. */
export const DocsSearch = DocsSearchNoDeps.pipe(
  Component.provide(SearchDocs.layer),
);
