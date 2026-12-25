/*
 * The docs' folders and pages, with the open page marked. A folder is open
 * when it holds the open page, until the reader opens or closes it.
 */
import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { ChevronRight } from "lucide";
import { docsHref } from "../../docs-link";
import {
  holds,
  sameSegments,
  segmentsOf,
  type TreeNode,
} from "../../docs-tree";
import { icon } from "../../icons";
import { DocsNode } from "../../schema";

export const DocsTreeMessage = UiSchema.TaggedEnum({
  ToggledFolder: { id: Schema.String, open: Schema.Boolean },
});
type DocsTreeMessage = typeof DocsTreeMessage.Type;

const LINK =
  "flex min-h-7 items-center rounded-md px-2 py-1 text-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:bg-muted aria-[current=page]:font-medium aria-[current=page]:text-foreground";

interface Context {
  readonly current: ReadonlyArray<string>;
  readonly chosen: Readonly<Record<string, boolean>>;
}

const nodes = (
  h: Html.H<DocsTreeMessage>,
  list: ReadonlyArray<TreeNode>,
  context: Context,
  prefix: string,
): View.Children<DocsTreeMessage, never> =>
  list.map((node, index) => {
    const id = `${prefix}/${index}`;
    if (node.type === "separator")
      return h.div
        .key(id)
        .class(
          "mt-4 mb-1 px-2 text-xs font-medium tracking-wide text-muted-foreground uppercase first:mt-0",
        )
        .children(node.name ?? "");
    if (node.type === "page")
      return h.a
        .key(id)
        .attr("href", docsHref(segmentsOf(node.url)))
        .attr(
          "aria-current",
          sameSegments(segmentsOf(node.url), context.current)
            ? "page"
            : undefined,
        )
        .class(LINK)
        .children(node.name);
    // A folder's choice follows its name, not its position, so a docs edit above it cannot move the choice.
    const folderId = `${prefix}/${node.name}`;
    const open =
      context.chosen[folderId] ??
      (holds(node, context.current) || node.defaultOpen === true);
    const toggle = DocsTreeMessage.ToggledFolder({ id: folderId, open: !open });
    const heading = "flex-1 font-medium text-foreground";
    return h.div.key(id).children(
      h.div.class("flex items-center").children(
        node.index
          ? h.a
              .attr("href", docsHref(segmentsOf(node.index.url)))
              .attr(
                "aria-current",
                sameSegments(segmentsOf(node.index.url), context.current)
                  ? "page"
                  : undefined,
              )
              .class(LINK, heading)
              .children(node.name)
          : h.button
              .attr("type", "button")
              .class(LINK, heading, "cursor-pointer text-left")
              .on("click", toggle)
              .children(node.name),
        h.button
          .attr("type", "button")
          .attr("aria-label", `${open ? "Collapse" : "Expand"} ${node.name}`)
          .attr("aria-expanded", open ? "true" : "false")
          .class(
            "grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
          )
          .on("click", toggle)
          .children(
            icon(
              h,
              ChevronRight,
              open
                ? "size-3.5 rotate-90 transition-transform"
                : "size-3.5 transition-transform",
            ),
          ),
      ),
      open
        ? h.div
            .class("ml-2 border-l pl-1.5")
            .children(nodes(h, node.children, context, folderId))
        : null,
    );
  });

export const DocsTree = Html.component({
  name: "DocsTree",
  props: Schema.Struct({
    nodes: Schema.Array(DocsNode),
    /** The open page's segments. */
    current: Schema.Array(Schema.String),
  }),
  // What the reader chose, by the folder names down to it; it wins over "holds the open page".
  model: Schema.Struct({
    chosen: Schema.Record(Schema.String, Schema.Boolean),
  }),
  message: DocsTreeMessage,
  restore: false,
}).make({
  init: () => ({ chosen: {} }),
  update: ($, message) =>
    DocsTreeMessage.match(message, {
      ToggledFolder: ({ id, open }) =>
        $.evolve({ chosen: (chosen) => ({ ...chosen, [id]: open }) }),
    }),
  view: (h, model) =>
    h.nav
      .attr("aria-label", "Docs pages")
      .class("flex flex-col gap-0.5")
      .children(
        nodes(
          h,
          h.props.nodes,
          { current: h.props.current, chosen: model.chosen },
          "",
        ),
      ),
});
