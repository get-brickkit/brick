/*
 * The app's API reference: the operations of each OpenAPI document in a
 * sidebar, and the open one beside it with its parameters, body, responses
 * and Try it. The address names the open operation (`#/apis/<document>/
 * <method>/<path>`); one that names none opens the first.
 */
import { Component, Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Search } from "lucide";
import {
  apiEntries,
  apiHref,
  filterGroups,
  selectOperation,
  type ApiEntry,
  type ApiSelection,
} from "../api-operations";
import { OpenApiDocuments } from "../queries/OpenApiDocuments";
import { Empty, Input, ScrollArea, icon } from "../ui";
import {
  METHOD_COLOR,
  OperationHeader,
  ParametersSection,
  RequestBodySection,
  ResponsesSection,
} from "./api-detail";
import { operationDetail } from "./api-schema";
import { ApiPlayground } from "./api-playground";

/**
 * The reference scrolls with the page, so the place in it is kept here: the
 * other views are shorter and the browser would move the page back to the
 * top. Another operation starts at the top too.
 */
export const KeepScroll = Mount.make(
  "KeepScroll",
  { args: { hidden: Schema.Boolean, operation: Schema.String } },
  (_node: HTMLElement, _args, changes) =>
    Effect.gen(function* () {
      let kept = 0;
      let hidden = true;
      let operation: string | undefined;
      const onScroll = () => {
        if (!hidden) kept = window.scrollY;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          window.addEventListener("scroll", onScroll, { passive: true }),
        ),
        () => Effect.sync(() => window.removeEventListener("scroll", onScroll)),
      );
      // `changes` starts with the current args.
      yield* Stream.runForEach(changes, (args) =>
        Effect.sync(() => {
          const moved = operation !== undefined && operation !== args.operation;
          const shown = hidden && !args.hidden;
          hidden = args.hidden;
          if (moved) kept = 0;
          operation = args.operation;
          // After the frame: the Router moves the page to the top as it navigates, and the view is still hidden until it paints.
          if (!args.hidden && (moved || shown))
            requestAnimationFrame(() => {
              if (!hidden) window.scrollTo(0, kept);
            });
        }),
      );
      return Component.noop;
    }),
);

export const ApiReferenceMessage = UiSchema.TaggedEnum({
  UpdatedFilter: { filter: Schema.String },
  PressedEscapeInFilter: {},
});

const link =
  "flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:bg-muted aria-[current=page]:font-medium aria-[current=page]:text-foreground";

const ApiReferenceDef = Html.component({
  name: "ApiReference",
  props: Schema.Struct({
    /** Changes each time the app starts; the documents load again. */
    revision: Schema.Number,
    appUrl: Schema.optionalKey(Schema.String),
    /** The address after `#/apis/`, which names the operation to open. */
    path: Schema.Array(Schema.String),
    hidden: Schema.Boolean,
  }),
  model: Schema.Struct({ filter: Schema.String }),
  message: ApiReferenceMessage,
  queries: {
    documents: {
      query: OpenApiDocuments,
      args: ({ props }) => ({ revision: props.revision }),
    },
  },
});

export const ApiReferenceNoDeps = ApiReferenceDef.make({
  init: () => ({ filter: "" }),
  update: ($, message) =>
    ApiReferenceMessage.match(message, {
      UpdatedFilter: ({ filter }) => $.evolve({ filter }),
      PressedEscapeInFilter: () => $.evolve({ filter: "" }),
    }),
  view: (h, model) => {
    const documents = AsyncResult.isSuccess(h.queries.documents)
      ? h.queries.documents.value
      : undefined;
    const entries: ApiEntry[] = documents
      ? apiEntries(documents, h.props.appUrl)
      : [];
    const selected: ApiSelection | undefined = selectOperation(entries, [
      ...h.props.path,
    ]);
    const key = selected
      ? `${selected.entry.slug} ${selected.operation.method} ${selected.operation.path}`
      : "";
    const operation = selected
      ? operationDetail(selected.entry.document, selected.operation)
      : undefined;

    const shown = entries
      .map((entry) => ({
        entry,
        groups: filterGroups(entry.groups, model.filter),
      }))
      .filter(({ groups }) => groups.length > 0);
    const named = entries.length > 1;
    const sidebar = h.div.class("flex flex-col gap-3").children(
      h.div.class("relative").children(
        icon(
          h,
          Search,
          "pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground",
        ),
        Input(h)
          .class("pl-8")
          .attr("type", "search")
          .attr("placeholder", "Filter operations")
          .attr("aria-label", "Filter operations")
          .value(model.filter)
          .on("input", ({ value }) =>
            ApiReferenceMessage.UpdatedFilter({ filter: value }),
          )
          .on("keydown", ({ key }) =>
            key === "Escape"
              ? ApiReferenceMessage.PressedEscapeInFilter()
              : undefined,
          ),
      ),
      h.nav
        .attr("aria-label", "API operations")
        .class("flex flex-col gap-0.5")
        .children(
          shown.length === 0
            ? h.div
                .class("px-2 py-3 text-center text-xs text-muted-foreground")
                .children("No operations")
            : null,
          shown.map(({ entry, groups }) =>
            h.div
              .key(entry.slug)
              .class("flex flex-col gap-0.5")
              .children(
                // The document switcher: each document's operations under its name.
                named
                  ? h.div
                      .class("mt-4 mb-1 px-2 text-sm font-semibold first:mt-0")
                      .children(entry.title)
                  : null,
                groups.map((group) =>
                  h.div
                    .key(group.name)
                    .class("flex flex-col gap-0.5 not-first:mt-3")
                    .children(
                      group.name || groups.length > 1
                        ? h.div
                            .class(
                              "mb-1 px-2 text-xs font-medium tracking-wide text-muted-foreground uppercase",
                            )
                            .children(group.name || "Other")
                        : null,
                      group.operations.map((item) =>
                        h.a
                          .key(`${item.method} ${item.path}`)
                          .attr(
                            "href",
                            apiHref(entry.slug, item.method, item.path),
                          )
                          .attr(
                            "aria-current",
                            selected?.entry === entry &&
                              selected.operation.method === item.method &&
                              selected.operation.path === item.path
                              ? "page"
                              : "false",
                          )
                          .attr(
                            "title",
                            `${item.method.toUpperCase()} ${item.path}`,
                          )
                          .class(link)
                          .children(
                            h.span
                              .class(
                                "w-10 shrink-0 font-mono text-[10px] font-semibold uppercase",
                                METHOD_COLOR[item.method],
                              )
                              .children(item.method),
                            h.span
                              .class(
                                "min-w-0 truncate",
                                item.deprecated ? "line-through" : "",
                              )
                              .children(item.title),
                          ),
                      ),
                    ),
                ),
              ),
          ),
        ),
    );

    return h.div
      .class("flex min-h-[calc(100svh-3.5rem)]")
      .onMount(KeepScroll({ hidden: h.props.hidden, operation: key }))
      .children(
        // One sidebar: beside the operation on wide screens, in a fold above it on narrow ones.
        h.aside
          .class(
            "sticky top-14 hidden h-[calc(100svh-3.5rem)] w-72 shrink-0 border-r lg:block",
          )
          .children(
            ScrollArea(h, { class: "h-full" }).children(
              h.div.class("p-3").children(sidebar),
            ),
          ),
        h.div.class("min-w-0 flex-1").children(
          h.details
            .class("border-b p-3 lg:hidden")
            .children(
              h.summary
                .class("cursor-pointer text-sm font-medium")
                .children("Operations"),
              h.div.class("mt-3").children(sidebar),
            ),
          AsyncResult.match(h.queries.documents, {
            onInitial: () => Empty(h, "Loading API documents"),
            onFailure: () =>
              Empty(
                h,
                "Could not load the API documents",
                "Reload the page, or restart the app",
              ),
            onSuccess: () =>
              operation === undefined
                ? Empty(
                    h,
                    "No operations to show",
                    "The API documents list no paths",
                  )
                : h.div
                    .class(
                      "mx-auto grid max-w-[90rem] items-start gap-8 px-6 py-8 max-sm:px-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]",
                    )
                    .children(
                      h.article
                        .class("flex min-w-0 flex-col gap-8")
                        .children(
                          OperationHeader(h, operation),
                          ParametersSection(h, operation.parameters),
                          RequestBodySection(h, operation.requestBody),
                          ResponsesSection(h, operation.responses),
                        ),
                      // A new operation mounts a fresh Try it, with its own examples.
                      h.div
                        .class(
                          "min-w-0 xl:sticky xl:top-20 xl:max-h-[calc(100svh-6rem)] xl:overflow-y-auto",
                        )
                        .children(
                          ApiPlayground(h, {
                            key,
                            props: { operation, storageKey: key },
                          }),
                        ),
                    ),
          }),
        ),
      );
  },
});

export const ApiReference = ApiReferenceNoDeps.pipe(
  Component.provide(OpenApiDocuments.layer),
);
