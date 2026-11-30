/*
 * What a docs page can use without importing: the HTML tags it draws with the
 * dashboard's look, and the components the Fumadocs MDX set offers (Callout,
 * Cards, Steps, Tabs, Accordions, Files, Banner, TypeTable, code blocks with a
 * copy button). The project's own components are merged over these, so they
 * may replace any of them.
 *
 * Every entry is a `DocsComponent`: a view function of the page's `h`. The
 * ones that need state (tabs, the copy button) place a component of their
 * own, keyed by where they sit in the page. Native elements do the rest
 * (`details` for accordions and folders).
 */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import {
  CircleCheck,
  CircleX,
  ChevronRight,
  File as FileIcon,
  Folder as FolderIcon,
  Info,
  Lightbulb,
  TriangleAlert,
} from "lucide";
import {
  attributesOf,
  isElement,
  tabsOf,
  textOf,
  type DocsComponent,
  type DocsComponents,
} from "../../docs-runtime";
import { docsHref, docsLinkHref, isOutsideLink } from "../../docs-link";
import { icon, type IconNode } from "../../icons";
import { DocsCopyButton } from "./DocsCopyButton";
import { DocsTabs, MAX_TABS } from "./DocsTabs";

const text = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : typeof value === "number"
      ? String(value)
      : undefined;

// ---------------------------------------------------------------------------
// HTML tags

const HEADING_CLASSES = {
  h1: "mt-10 mb-4 text-3xl font-semibold tracking-tight first:mt-0",
  h2: "mt-10 mb-3 border-b pb-2 text-xl font-semibold tracking-tight first:mt-0",
  h3: "mt-8 mb-2 text-lg font-semibold tracking-tight",
  h4: "mt-6 mb-2 text-base font-semibold",
  h5: "mt-5 mb-1.5 text-sm font-semibold",
  h6: "mt-5 mb-1.5 text-sm font-semibold text-muted-foreground",
} as const;

/** A heading whose text links to itself, so its address can be copied. */
const heading =
  (tag: keyof typeof HEADING_CLASSES): DocsComponent<{ id?: string }> =>
  (h, props, children, docs) => {
    const root = h[tag].class("scroll-mt-20", HEADING_CLASSES[tag]);
    const id = text(props.id);
    return id === undefined
      ? root.children(children)
      : root
          .attr("id", id)
          .children(
            h.a
              .attr("href", docsHref(docs.slugs, id))
              .class(
                "text-inherit no-underline decoration-muted-foreground/50 underline-offset-4 hover:underline",
              )
              .children(children),
          );
  };

const Anchor: DocsComponent<{ href?: string; title?: string }> = (
  h,
  props,
  children,
  docs,
) => {
  const href = text(props.href);
  const resolved =
    href === undefined ? undefined : docsLinkHref(href, docs.slugs);
  const outside = resolved !== undefined && isOutsideLink(resolved);
  return h.a
    .attrs({
      href: resolved,
      title: text(props.title),
      target: outside ? "_blank" : undefined,
      rel: outside ? "noreferrer noopener" : undefined,
    })
    .class(
      "font-medium underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground",
    )
    .children(children);
};

const Paragraph: DocsComponent = (h, _props, children) =>
  h.p.class("my-4 leading-7").children(children);

const List =
  (tag: "ul" | "ol"): DocsComponent<{ class?: string }> =>
  (h, props, children) =>
    h[tag]
      .class(
        "my-4 space-y-1.5 leading-7",
        text(props.class)?.includes("contains-task-list")
          ? "list-none pl-0"
          : tag === "ul"
            ? "ml-6 list-disc"
            : "ml-6 list-decimal",
      )
      .children(children);

const ListItem: DocsComponent<{ class?: string }> = (h, props, children) =>
  h.li
    .class(
      "[&>ol]:my-1 [&>p]:my-1 [&>ul]:my-1",
      text(props.class)?.includes("task-list-item") &&
        "[&>input]:mr-2 [&>input]:align-middle",
    )
    .children(children);

const Quote: DocsComponent = (h, _props, children) =>
  h.blockquote
    .class("my-4 border-l-2 pl-4 text-muted-foreground italic")
    .children(children);

const Rule: DocsComponent = (h) => h.hr.class("my-8");

const Table: DocsComponent = (h, _props, children) =>
  h.div
    .class("my-4 w-full overflow-x-auto rounded-lg border")
    .children(h.table.class("w-full text-sm").children(children));

const HeadCell: DocsComponent<{ align?: string }> = (h, props, children) =>
  h.th
    .attr("align", text(props.align))
    .class("border-b bg-muted/40 px-3 py-2 text-left font-medium")
    .children(children);

const Cell: DocsComponent<{ align?: string }> = (h, props, children) =>
  h.td
    .attr("align", text(props.align))
    .class("border-b px-3 py-2 align-top last:border-b-0")
    .children(children);

const Image: DocsComponent<{
  src?: string;
  alt?: string;
  title?: string;
  width?: string;
  height?: string;
}> = (h, props) =>
  h.img
    .attrs({
      src: text(props.src),
      alt: text(props.alt) ?? "",
      title: text(props.title),
      width: text(props.width),
      height: text(props.height),
      loading: "lazy",
    })
    .class("my-4 max-w-full rounded-lg border");

// ---------------------------------------------------------------------------
// Code

interface CodeBlockOptions {
  readonly title: string | undefined;
  readonly text: string;
  /** The attributes the highlighter put on `pre`: its class and the theme's colors. */
  readonly attributes: Readonly<Record<string, string>>;
}

const codeBlock = <M>(
  h: Html.H<M>,
  options: CodeBlockOptions,
  path: string,
  content: View.Children<M>,
) =>
  h.div
    .class(
      "group/code relative my-4 overflow-hidden rounded-lg border bg-muted/40 text-[13px]",
    )
    .children(
      options.title
        ? h.div
            .class(
              "border-b px-3 py-1.5 font-mono text-xs text-muted-foreground",
            )
            .children(options.title)
        : null,
      h.pre
        .attrs(options.attributes)
        .class("docs-pre overflow-x-auto p-3 leading-relaxed")
        .children(content),
      DocsCopyButton(h, { key: path, props: { text: options.text } }),
    );

const Pre: DocsComponent<Record<string, unknown>> = (
  h,
  props,
  children,
  docs,
) => {
  const { title, icon: _icon, ...rest } = props;
  return codeBlock(
    h,
    {
      title: text(title),
      text: textOf(docs.elements),
      attributes: attributesOf(rest),
    },
    docs.path,
    children,
  );
};

const DynamicCodeBlock: DocsComponent<{
  code?: string;
  title?: string;
  lang?: string;
}> = (h, props, _children, docs) =>
  codeBlock(
    h,
    { title: text(props.title), text: text(props.code) ?? "", attributes: {} },
    docs.path,
    [h.code(text(props.code) ?? "")],
  );

// ---------------------------------------------------------------------------
// Tabs

const TabsGroup: DocsComponent<Record<string, unknown>> = (
  h,
  props,
  _children,
  docs,
) => {
  const { labels, panels, initial } = tabsOf(props, docs.elements);
  const slots: Record<string, unknown> = {};
  panels.slice(0, MAX_TABS).forEach((panel, index) => {
    slots[`panel${index}`] = panel === undefined ? null : docs.render(panel);
  });
  return DocsTabs(h, {
    key: docs.path,
    props: { labels, initial },
    slots: slots as never,
  });
};

/** Tab panels are drawn by their group; this is one standing on its own. */
const Tab: DocsComponent = (h, _props, children) => h.div.children(children);

// ---------------------------------------------------------------------------
// Callout, banner, cards, steps

const CALLOUTS: Record<string, { icon: IconNode; className: string }> = {
  info: {
    icon: Info,
    className:
      "border-sky-500/40 bg-sky-500/10 [&>svg]:text-sky-600 dark:[&>svg]:text-sky-400",
  },
  warn: {
    icon: TriangleAlert,
    className:
      "border-amber-500/40 bg-amber-500/10 [&>svg]:text-amber-600 dark:[&>svg]:text-amber-400",
  },
  error: {
    icon: CircleX,
    className:
      "border-destructive/40 bg-destructive/10 [&>svg]:text-destructive",
  },
  success: {
    icon: CircleCheck,
    className: "border-positive/40 bg-positive/10 [&>svg]:text-positive",
  },
  idea: {
    icon: Lightbulb,
    className:
      "border-violet-500/40 bg-violet-500/10 [&>svg]:text-violet-600 dark:[&>svg]:text-violet-400",
  },
};
const CALLOUT_ALIASES: Record<string, string> = {
  warning: "warn",
  tip: "idea",
};

const Callout: DocsComponent<{ type?: string; title?: string }> = (
  h,
  props,
  children,
) => {
  const kind = text(props.type) ?? "info";
  const style = CALLOUTS[CALLOUT_ALIASES[kind] ?? kind] ?? CALLOUTS.info!;
  const title = text(props.title);
  return h.div
    .attr("role", "note")
    .class(
      "my-4 flex gap-2.5 rounded-lg border p-3 text-sm [&>svg]:mt-0.5 [&>svg]:shrink-0",
      style.className,
    )
    .children(
      icon(h, style.icon, "size-4"),
      h.div
        .class(
          "min-w-0 flex-1 [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_p]:my-1.5",
        )
        .children(
          title ? h.div.class("mb-1 font-medium").children(title) : null,
          children,
        ),
    );
};

const Banner: DocsComponent = (h, _props, children) =>
  h.div
    .class("my-4 rounded-lg bg-muted px-3 py-2 text-center text-sm font-medium")
    .children(children);

const Cards: DocsComponent = (h, _props, children) =>
  h.div.class("my-4 grid gap-3 sm:grid-cols-2").children(children);

const Card: DocsComponent<{
  title?: string;
  description?: string;
  href?: string;
}> = (h, props, children, docs) => {
  const href = text(props.href);
  const body = [
    text(props.title)
      ? h.div.class("font-medium").children(text(props.title))
      : null,
    text(props.description)
      ? h.div
          .class("mt-1 text-sm text-muted-foreground")
          .children(text(props.description))
      : null,
    children.length > 0
      ? h.div
          .class("mt-1 text-sm text-muted-foreground [&>p]:my-1")
          .children(children)
      : null,
  ];
  const frame =
    "block rounded-lg border bg-card p-4 text-card-foreground no-underline";
  if (href === undefined) return h.div.class(frame).children(body);
  const resolved = docsLinkHref(href, docs.slugs);
  const outside = isOutsideLink(resolved);
  return h.a
    .attrs({
      href: resolved,
      target: outside ? "_blank" : undefined,
      rel: outside ? "noreferrer noopener" : undefined,
    })
    .class(
      frame,
      "transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 outline-none",
    )
    .children(body);
};

const Steps: DocsComponent = (h, _props, children) =>
  h.div
    .class("my-4 ml-3 border-l pl-6 [counter-reset:step]")
    .children(children);

const Step: DocsComponent = (h, _props, children) =>
  h.div
    .class(
      "relative pb-6 last:pb-0 [counter-increment:step] before:absolute before:top-0 before:-left-[2.375rem] before:grid before:size-6 before:place-items-center before:rounded-full before:border before:bg-muted before:text-xs before:font-medium before:content-[counter(step)] [&>:first-child]:mt-0 [&>h3]:mb-2",
    )
    .children(children);

// ---------------------------------------------------------------------------
// Accordions, files

const Accordions: DocsComponent = (h, _props, children) =>
  h.div
    .class("my-4 divide-y overflow-hidden rounded-lg border")
    .children(children);

const Accordion: DocsComponent<{ title?: string; id?: string }> = (
  h,
  props,
  children,
) =>
  h.details
    .attr("id", text(props.id))
    .class("group")
    .children(
      h.summary
        .class(
          "flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-medium outline-none hover:bg-muted/50 focus-visible:bg-muted/50 [&::-webkit-details-marker]:hidden",
        )
        .children(
          icon(
            h,
            ChevronRight,
            "size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90",
          ),
          text(props.title) ?? "",
        ),
      h.div
        .class(
          "border-t px-3 py-3 text-sm [&>:first-child]:mt-0 [&>:last-child]:mb-0",
        )
        .children(children),
    );

const Files: DocsComponent = (h, _props, children) =>
  h.div.class("my-4 rounded-lg border bg-card p-2 text-sm").children(children);

const Folder: DocsComponent<{
  name?: string;
  defaultOpen?: boolean | string;
}> = (h, props, children) =>
  h.details
    // Closed unless it asks, as Fumadocs' Folder is.
    .attr(
      "open",
      props.defaultOpen === true || props.defaultOpen === "true"
        ? ""
        : undefined,
    )
    .class("group")
    .children(
      h.summary
        .class(
          "flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1 outline-none hover:bg-muted focus-visible:bg-muted [&::-webkit-details-marker]:hidden",
        )
        .children(
          icon(
            h,
            ChevronRight,
            "size-3 text-muted-foreground transition-transform group-open:rotate-90",
          ),
          icon(h, FolderIcon, "size-4 text-muted-foreground"),
          text(props.name) ?? "",
        ),
      h.div.class("ml-3 border-l pl-2").children(children),
    );

const File: DocsComponent<{ name?: string }> = (h, props) =>
  h.div
    .class("flex items-center gap-1.5 px-2 py-1 pl-6")
    .children(
      icon(h, FileIcon, "size-4 text-muted-foreground"),
      text(props.name) ?? "",
    );

// ---------------------------------------------------------------------------
// Type tables, the page's own table of contents

interface TypeRow {
  type?: unknown;
  description?: unknown;
  default?: unknown;
  required?: boolean;
  deprecated?: boolean;
}

const TypeTable: DocsComponent<{ type?: Record<string, TypeRow> }> = (
  h,
  props,
  _children,
  docs,
) => {
  const rows = Object.entries(props.type ?? {});
  /** A value MDX gave as text, or as an element of its own. */
  const content = (value: unknown) =>
    typeof value === "string"
      ? value
      : isElement(value)
        ? docs.render(value)
        : value === undefined
          ? ""
          : String(value);
  const head = "border-b bg-muted/40 px-3 py-2 text-left font-medium";
  return h.div.class("my-4 w-full overflow-x-auto rounded-lg border").children(
    h.table.class("w-full text-sm").children(
      h.thead.children(
        h.tr.children(
          h.th.class(head).children("Prop"),
          h.th.class(head).children("Type"),
          h.th.class(head).children("Default"),
        ),
      ),
      h.tbody.children(
        rows.map(([name, row]) =>
          h.tr
            .key(name)
            .class("align-top [&:not(:last-child)>td]:border-b")
            .children(
              h.td
                .class("px-3 py-2")
                .children(
                  h.code
                    .class("font-mono text-xs")
                    .children(name, row.required ? "" : "?"),
                  row.deprecated
                    ? h.span
                        .class("ml-1 text-xs text-destructive")
                        .children("deprecated")
                    : null,
                  row.description === undefined
                    ? null
                    : h.div
                        .class("mt-1 text-xs text-muted-foreground")
                        .children(content(row.description)),
                ),
              h.td
                .class("px-3 py-2 font-mono text-xs")
                .children(content(row.type)),
              h.td
                .class("px-3 py-2 font-mono text-xs")
                .children(content(row.default)),
            ),
        ),
      ),
    ),
  );
};

const InlineTOC: DocsComponent<{
  items?: ReadonlyArray<{ title?: unknown; url?: string; depth?: number }>;
}> = (h, props, _children, docs) => {
  const items = props.items ?? docs.headings;
  return h.details
    .class("group my-4 rounded-lg border bg-card text-sm")
    .children(
      h.summary
        .class(
          "flex cursor-pointer list-none items-center gap-2 px-3 py-2 font-medium [&::-webkit-details-marker]:hidden",
        )
        .children(
          icon(
            h,
            ChevronRight,
            "size-3.5 transition-transform group-open:rotate-90",
          ),
          "Table of contents",
        ),
      h.ul.class("flex flex-col gap-1 border-t px-3 py-2").children(
        items.map((item, index) =>
          h.li
            .key(String(index))
            .attr(
              "style",
              `padding-left:${Math.max((item.depth ?? 2) - 2, 0) * 12}px`,
            )
            .children(
              h.a
                .attr(
                  "href",
                  docsHref(docs.slugs, (item.url ?? "").replace(/^#/, "")),
                )
                .class("text-muted-foreground hover:text-foreground")
                .children(
                  typeof item.title === "string"
                    ? item.title
                    : String(item.title ?? ""),
                ),
            ),
        ),
      ),
    );
};

/** Fumadocs components that need a build step or the network to work. */
const unavailable =
  (name: string): DocsComponent =>
  (h, props, children, docs) =>
    Callout(
      h,
      { type: "warn", title: `<${name}> is not available here` },
      [
        "It needs a build step or the network, so it shows on your docs site but not in the dashboard.",
      ],
      docs,
    );

// ---------------------------------------------------------------------------

export const builtinComponents: DocsComponents = {
  h1: heading("h1"),
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  h5: heading("h5"),
  h6: heading("h6"),
  a: Anchor,
  p: Paragraph,
  ul: List("ul"),
  ol: List("ol"),
  li: ListItem,
  blockquote: Quote,
  hr: Rule,
  table: Table,
  th: HeadCell,
  td: Cell,
  img: Image,
  pre: Pre,
  Callout,
  Banner,
  Cards,
  Card,
  Steps,
  Step,
  Accordions,
  Accordion,
  Files,
  File,
  Folder,
  TypeTable,
  InlineTOC,
  DynamicCodeBlock,
  Tabs: TabsGroup,
  Tab,
  // What the `npm` fence and `tab="..."` fences compile to.
  CodeBlockTabs: TabsGroup,
  CodeBlockTabsList: Tab,
  CodeBlockTabsTrigger: Tab,
  CodeBlockTab: Tab,
  AutoTypeTable: unavailable("AutoTypeTable"),
  GithubInfo: unavailable("GithubInfo"),
  GraphView: unavailable("GraphView"),
};
