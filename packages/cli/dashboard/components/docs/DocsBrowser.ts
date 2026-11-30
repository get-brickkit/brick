/*
 * The Docs tab once the docs are ready: the sidebar (search and page tree),
 * the open page, and its table of contents. The page, the tree and the
 * project's components are queries keyed by the docs' revision, so an edit to
 * the docs reads them again.
 */
import { Command, Component, Router, UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { AppRoute } from "../../routes";
import { splitAnchor } from "../../docs-link";
import { firstPage } from "../../docs-tree";
import { GetDocsInfo } from "../../queries/DocsInfo";
import { GetDocsPage } from "../../queries/DocsPage";
import { LoadDocsComponents } from "../../queries/DocsComponents";
import { Empty, ScrollArea } from "../../ui";
import { DocsContent } from "./DocsContent";
import { DocsSearch } from "./DocsSearch";
import { DocsToc } from "./DocsToc";
import { DocsTree } from "./DocsTree";

const WIDE = "(min-width: 1024px)";

const AppNavigation = Router.navigable(AppRoute);

export const DocsBrowserMessage = UiSchema.TaggedEnum({
  ChangedWide: { wide: Schema.Boolean },
  /** The tree or the page answered: the docs may need to open their first page. */
  ChangedInfo: {},
  ChangedPage: {},
});

const media = (query: string) =>
  typeof matchMedia === "function" && matchMedia(query).matches;

const notice = <M>(
  h: Html.H<M>,
  kind: "error" | "warn",
  title: string,
  body: string,
) =>
  h.div
    .class(
      "my-4 rounded-lg border p-3 text-sm",
      kind === "error"
        ? "border-destructive/40 bg-destructive/10"
        : "border-amber-500/40 bg-amber-500/10",
    )
    .children(
      h.div.class("font-medium").children(title),
      h.pre
        .class(
          "mt-1 font-mono text-xs whitespace-pre-wrap text-muted-foreground",
        )
        .children(body),
    );

const DocsBrowserNoDeps = Html.component({
  name: "DocsBrowser",
  props: Schema.Struct({
    /** The route's path: the page's slugs, and a heading's anchor on the last. */
    path: Schema.Array(Schema.String),
    revision: Schema.Number,
    /** What the docs are called when their tree does not say. */
    title: Schema.String,
    /** Whether the project supplied components of its own. */
    hasComponents: Schema.Boolean,
  }),
  model: Schema.Struct({ wide: Schema.Boolean }),
  message: DocsBrowserMessage,
  queries: {
    info: {
      query: GetDocsInfo,
      args: ({ props }) => ({ revision: props.revision }),
      onChange: () => DocsBrowserMessage.ChangedInfo(),
    },
    page: {
      query: GetDocsPage,
      args: ({ props }) => ({
        slugs: splitAnchor(props.path).slugs,
        revision: props.revision,
      }),
      // Never the last page's text under the next page's address.
      dropPrevious: true,
      onChange: () => DocsBrowserMessage.ChangedPage(),
    },
    components: {
      query: LoadDocsComponents,
      args: ({ props }) =>
        props.hasComponents ? { revision: props.revision } : undefined,
    },
  },
  restore: false,
}).make({
  init: () => ({ wide: media(WIDE) }),
  update: ($, message) => {
    // Open the first page when the docs have no index page of their own.
    const openFirst = () => {
      const missing = Option.exists(
        AsyncResult.error($.queries.page),
        (error) => error.status === 404,
      );
      const info = Option.getOrUndefined(AsyncResult.value($.queries.info));
      const first = info && firstPage(info.tree.children);
      return missing && first && splitAnchor($.props.path).slugs.length === 0
        ? $.run(
            AppNavigation.DocsPath.replace({
              params: { "*": first.join("/") },
            }).pipe(Command.asNoop),
          )
        : $.model;
    };
    return DocsBrowserMessage.match(message, {
      ChangedWide: ({ wide }) => $.evolve({ wide }),
      ChangedInfo: openFirst,
      ChangedPage: openFirst,
    });
  },
  subscriptions: () => [
    HtmlSubscription.onMediaQuery(WIDE, (wide) =>
      DocsBrowserMessage.ChangedWide({ wide }),
    ),
  ],
  view: (h, model) => {
    const { path, revision, title, hasComponents } = h.props;
    const { slugs, anchor } = splitAnchor(path);
    const info = Option.getOrUndefined(AsyncResult.value(h.queries.info));
    const name = info?.tree.name ?? title;
    const page = Option.getOrUndefined(AsyncResult.value(h.queries.page));
    const pageError = Option.getOrUndefined(AsyncResult.error(h.queries.page));
    const loadedComponents = Option.getOrUndefined(
      AsyncResult.value(h.queries.components),
    );
    const componentsError = Option.getOrUndefined(
      AsyncResult.error(h.queries.components),
    );
    // A page may use the project's components, so wait until they are in.
    const waitingForComponents =
      hasComponents &&
      loadedComponents === undefined &&
      componentsError === undefined;

    const sidebar = [
      DocsSearch(h, { key: "search", props: { revision } }),
      info
        ? DocsTree(h, {
            key: "tree",
            props: { nodes: info.tree.children, current: slugs },
          })
        : null,
    ];

    const body =
      pageError !== undefined && page === undefined
        ? pageError.status === 404
          ? Empty(h, "No such page", `There is no page at /${slugs.join("/")}`)
          : notice(
              h,
              "error",
              "The page could not be loaded",
              pageError.message,
            )
        : page === undefined || waitingForComponents
          ? Empty(h, "Loading page")
          : h.article.class("min-w-0").children(
              h.h1
                .class("text-3xl font-semibold tracking-tight")
                .children(page.title),
              page.description
                ? h.p
                    .class("mt-2 mb-8 text-base text-muted-foreground")
                    .children(page.description)
                : h.div.class("mb-8"),
              componentsError
                ? notice(
                    h,
                    "warn",
                    "Your components did not load",
                    componentsError.message,
                  )
                : null,
              page.error !== undefined
                ? notice(
                    h,
                    "error",
                    `${page.path} does not compile`,
                    page.error,
                  )
                : DocsContent(h, {
                    key: page.path,
                    props: {
                      path: page.path,
                      slugs,
                      code: page.code ?? "",
                      headings: page.toc,
                      components: loadedComponents ?? {},
                      anchor: anchor ?? null,
                    },
                  }),
            );

    return h.div.class("flex min-h-[calc(100svh-3.5rem)]").children(
      model.wide
        ? h.aside
            .class(
              "sticky top-14 h-[calc(100svh-3.5rem)] w-64 shrink-0 border-r",
            )
            .children(
              ScrollArea(h, { class: "h-full" }).children(
                h.div
                  .class("flex flex-col gap-3 p-3")
                  .children(
                    h.div
                      .class("px-1 pt-1 text-sm font-semibold")
                      .children(name),
                    sidebar,
                  ),
              ),
            )
        : null,
      h.div
        .class("min-w-0 flex-1")
        .children(
          model.wide
            ? null
            : h.details
                .class("border-b p-3")
                .children(
                  h.summary
                    .class("cursor-pointer text-sm font-medium")
                    .children(`${name}: pages and search`),
                  h.div.class("mt-3 flex flex-col gap-3").children(sidebar),
                ),
          h.div
            .class("mx-auto max-w-3xl px-6 py-10 max-sm:px-4")
            .children(body),
        ),
      h.aside
        .class(
          "sticky top-14 hidden h-[calc(100svh-3.5rem)] w-56 shrink-0 xl:block",
        )
        .children(
          ScrollArea(h, { class: "h-full" }).children(
            h.div.class("p-4 pt-10").children(
              page && page.error === undefined
                ? DocsToc(h, {
                    key: page.path,
                    props: { slugs, headings: page.toc },
                  })
                : null,
            ),
          ),
        ),
    );
  },
});

/** The browser with the queries it reads provided. */
export const DocsBrowser = DocsBrowserNoDeps.pipe(
  Component.provide([
    GetDocsInfo.layer,
    GetDocsPage.layer,
    LoadDocsComponents.layer,
  ]),
);
