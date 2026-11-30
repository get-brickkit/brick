/*
 * The running app as a left-to-right graph: clients, sockets, their services,
 * calls between services, and databases. Calls and health come from the recent
 * requests (`buildServiceGraph`), so the graph fills in as traffic arrives.
 * Hovering or focusing a node follows its calls; clicking keeps it lit. Hovering
 * an edge says what it carries in the footer. A graph
 * wider than its panel shrinks to fit, down to a size the text stays readable at.
 */
import { Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import {
  buildServiceGraph,
  connectedNodes,
  describeNode,
  fitScale,
  layoutGraph,
  NODE_HEIGHT,
  NODE_WIDTH,
  type EdgeKind,
  type GraphEdge,
  type GraphKind,
  type GraphLayout,
  type Health,
} from "../graph";
import { formatDuration } from "../format";
import { DashboardProvider } from "../dashboard-provider";
import type {
  ArchitectureSnapshot,
  TraceSummary,
} from "../../src/dashboard-protocol";
import { Empty, Panel } from "../ui";

// Edges use the same colors as the span types they come from.
const EDGE_STROKE: Record<EdgeKind, string> = {
  request: "stroke-span-request",
  websocket: "stroke-span-request",
  rpc: "stroke-span-rpc",
  sql: "stroke-span-sql",
  event: "stroke-span-event",
};
const EDGE_FILL: Record<EdgeKind, string> = {
  request: "fill-span-request",
  websocket: "fill-span-request",
  rpc: "fill-span-rpc",
  sql: "fill-span-sql",
  event: "fill-span-event",
};
const EDGE_LABEL: Record<EdgeKind, string> = {
  request: "Request",
  websocket: "WebSocket",
  rpc: "Service call",
  sql: "SQL",
  event: "Event",
};
const KIND_ACCENT: Record<GraphKind, string> = {
  client: "border-l-span-request",
  socket: "border-l-span-request",
  service: "border-l-span-action",
  database: "border-l-span-sql",
  events: "border-l-span-event",
  listener: "border-l-span-event",
};
const KIND_LABEL: Record<GraphKind, string> = {
  client: "Client",
  socket: "WebSocket",
  service: "Service",
  database: "Database",
  events: "Events",
  listener: "Listener",
};
const HEALTH_DOT: Record<Health, string> = {
  ok: "bg-positive",
  failing: "bg-destructive",
  idle: "bg-muted-foreground/40",
};
const HEALTH_LABEL: Record<Health, string> = {
  ok: "Healthy",
  failing: "Failing",
  idle: "Idle",
};
const HEALTHS = Object.keys(HEALTH_LABEL) as Health[];
/** What an edge carries: its kind, how many calls, and their average time. */
const describeEdge = (edge: GraphEdge): string =>
  `${EDGE_LABEL[edge.kind]}: ${
    edge.calls === 0
      ? "not seen yet"
      : `${edge.calls} call${edge.calls === 1 ? "" : "s"}${
          edge.avgMs === undefined
            ? ""
            : `, ${formatDuration(edge.avgMs)} average`
        }`
  }`;

const EDGE_KINDS = Object.keys(EDGE_LABEL) as EdgeKind[];

/** The layout of the last graph asked for: a hover re-renders without building it again. */
let last:
  | {
      architecture: ArchitectureSnapshot | null;
      traces: TraceSummary[];
      layout: GraphLayout;
    }
  | undefined;
const layoutOf = (
  architecture: ArchitectureSnapshot | null,
  traces: TraceSummary[],
): GraphLayout => {
  if (last?.architecture !== architecture || last.traces !== traces)
    last = {
      architecture,
      traces,
      layout: layoutGraph(buildServiceGraph(architecture, traces)),
    };
  return last.layout;
};

/** The width the canvas has to draw in, now and whenever it changes. */
export const ObserveCanvasWidth = Mount.makeStream(
  "ObserveCanvasWidth",
  {},
  (node: HTMLElement) =>
    Stream.callback<number>(
      Effect.fnUntraced(function* (queue) {
        const measure = () => {
          const style = getComputedStyle(node);
          Queue.offerUnsafe(
            queue,
            node.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight),
          );
        };
        const observer = yield* Effect.acquireRelease(
          Effect.sync(() => new ResizeObserver(measure)),
          (observer) => Effect.sync(() => observer.disconnect()),
        );
        observer.observe(node);
        measure();
      }),
    ),
);

export const ServiceGraphPanelMessage = UiSchema.TaggedEnum({
  PointerEnteredNode: { id: Schema.String },
  PointerLeftNode: {},
  PointerEnteredEdge: { id: Schema.String },
  PointerLeftEdge: {},
  FocusedNode: { id: Schema.String },
  BlurredNode: {},
  ClickedNode: { id: Schema.String },
  ResizedCanvas: { width: Schema.Number },
});

export const ServiceGraphPanel = Html.component({
  name: "ServiceGraphPanel",
  props: Schema.Struct({}),
  model: Schema.Struct({
    hovered: Schema.NullOr(Schema.String),
    /** The edge under the pointer, which the footer describes. */
    hoveredEdge: Schema.NullOr(Schema.String),
    selected: Schema.NullOr(Schema.String),
    /** Pixels the canvas has to draw in; zero until measured. */
    available: Schema.Number,
  }),
  message: ServiceGraphPanelMessage,
  reads: { dashboard: DashboardProvider },
  // A hover and a measurement belong to the page that is gone.
  restore: false,
}).make({
  init: () => ({
    hovered: null,
    hoveredEdge: null,
    selected: null,
    available: 0,
  }),
  update: ($, message) =>
    ServiceGraphPanelMessage.match(message, {
      PointerEnteredNode: ({ id }) => $.evolve({ hovered: id }),
      PointerLeftNode: () => $.evolve({ hovered: null }),
      PointerEnteredEdge: ({ id }) => $.evolve({ hoveredEdge: id }),
      PointerLeftEdge: () => $.evolve({ hoveredEdge: null }),
      FocusedNode: ({ id }) => $.evolve({ hovered: id }),
      BlurredNode: () => $.evolve({ hovered: null }),
      ClickedNode: ({ id }) =>
        $.evolve({ selected: $.model.selected === id ? null : id }),
      ResizedCanvas: ({ width }) => $.evolve({ available: width }),
    }),
  view: (h, model) => {
    const { architecture, traces } = h.reads.dashboard;
    const layout = layoutOf(architecture, traces);
    const scale = fitScale(layout.width, model.available);
    const focus = model.hovered ?? model.selected;
    const focused = layout.nodes.find((node) => node.id === focus);
    const hoveredEdge = layout.edges.find(
      (edge) => edge.id === model.hoveredEdge,
    );
    const connected = connectedNodes(layout, focus);

    return Panel(h).children(
      h.div
        .class("flex flex-wrap items-start justify-between gap-4 p-4")
        .children(
          h.div(
            h.h2
              .class("text-base leading-6 font-semibold")
              .children("Service graph"),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                "Clients, WebSockets, services, databases, and observed calls",
              ),
          ),
          h.div
            .class(
              "flex flex-col items-end gap-1 text-xs text-muted-foreground",
            )
            .children(
              h.div
                .class("flex flex-wrap gap-x-4 gap-y-1")
                .children(
                  HEALTHS.map((health) =>
                    h.span
                      .key(health)
                      .class("inline-flex items-center gap-1.5")
                      .children(
                        h.i.class("size-2", HEALTH_DOT[health]),
                        HEALTH_LABEL[health],
                      ),
                  ),
                ),
              h.div.class("flex flex-wrap gap-x-4 gap-y-1").children(
                EDGE_KINDS.map((kind) =>
                  h.span
                    .key(kind)
                    .class("inline-flex items-center gap-1.5")
                    .children(
                      h.svg
                        .attrs({
                          width: "14",
                          height: "6",
                          "aria-hidden": "true",
                        })
                        .children(
                          h.line
                            .attrs({
                              x1: "0",
                              y1: "3",
                              x2: "14",
                              y2: "3",
                              "stroke-width": "2",
                            })
                            .class(EDGE_STROKE[kind]),
                        ),
                      EDGE_LABEL[kind],
                    ),
                ),
              ),
            ),
        ),
      layout.nodes.length === 0
        ? h.div
            .class("border-t")
            .children(Empty(h, "Waiting for the application to start"))
        : [
            h.div
              .key("canvas")
              .class(
                "overflow-x-auto border-t bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] bg-size-[16px_16px] p-6",
              )
              .onMount(
                ObserveCanvasWidth().pipe(
                  Mount.map((width) =>
                    ServiceGraphPanelMessage.ResizedCanvas({ width }),
                  ),
                ),
              )
              .children(
                h.div
                  .class("mx-auto")
                  .style({
                    width: `${layout.width * scale}px`,
                    height: `${layout.height * scale}px`,
                  })
                  .children(
                    h.div
                      .class("relative origin-top-left")
                      .style({
                        width: `${layout.width}px`,
                        height: `${layout.height}px`,
                        transform: `scale(${scale})`,
                      })
                      .children(
                        h.svg
                          .attrs({
                            width: String(layout.width),
                            height: String(layout.height),
                            "aria-hidden": "true",
                          })
                          .class("absolute inset-0 overflow-visible")
                          .children(
                            h.defs.children(
                              EDGE_KINDS.map((kind) =>
                                h.marker
                                  .key(kind)
                                  .attrs({
                                    id: `arrow-${kind}`,
                                    viewBox: "0 0 8 8",
                                    refX: "7",
                                    refY: "4",
                                    markerWidth: "8",
                                    markerHeight: "8",
                                    markerUnits: "userSpaceOnUse",
                                    orient: "auto",
                                  })
                                  .children(
                                    h.path
                                      .attrs({ d: "M0 0 L8 4 L0 8 z" })
                                      .class(EDGE_FILL[kind]),
                                  ),
                              ),
                            ),
                            layout.edges.flatMap((edge) => {
                              const active =
                                focus === null
                                  ? true
                                  : edge.from === focus || edge.to === focus;
                              // Wider than the line it follows, so it is easy to point at.
                              const hit = h.path
                                .key(`${edge.id}:hit`)
                                .attrs({
                                  d: edge.path,
                                  fill: "none",
                                  stroke: "transparent",
                                  "stroke-width": "12",
                                  "data-edge": edge.id,
                                })
                                .on(
                                  "pointerenter",
                                  ServiceGraphPanelMessage.PointerEnteredEdge({
                                    id: edge.id,
                                  }),
                                )
                                .on(
                                  "pointerleave",
                                  ServiceGraphPanelMessage.PointerLeftEdge(),
                                );
                              const line = h.path
                                .key(edge.id)
                                .attrs({
                                  d: edge.path,
                                  fill: "none",
                                  "stroke-width": String(
                                    1.5 +
                                      Math.min(
                                        Math.log2(edge.calls + 1) / 3,
                                        1.5,
                                      ),
                                  ),
                                  "stroke-dasharray":
                                    edge.calls === 0 ? "4 4" : undefined,
                                  "marker-end": `url(#arrow-${edge.kind})`,
                                })
                                .class(
                                  EDGE_STROKE[edge.kind],
                                  "transition-opacity",
                                  active
                                    ? edge.calls === 0
                                      ? "opacity-40"
                                      : "opacity-80"
                                    : "opacity-10",
                                );
                              return [line, hit];
                            }),
                          ),
                        layout.nodes.map((node) =>
                          h.button
                            .key(node.id)
                            .attr("type", "button")
                            .attr("title", describeNode(node))
                            .attr(
                              "aria-pressed",
                              model.selected === node.id ? "true" : "false",
                            )
                            .on(
                              "click",
                              ServiceGraphPanelMessage.ClickedNode({
                                id: node.id,
                              }),
                            )
                            .on(
                              "pointerenter",
                              ServiceGraphPanelMessage.PointerEnteredNode({
                                id: node.id,
                              }),
                            )
                            .on(
                              "pointerleave",
                              ServiceGraphPanelMessage.PointerLeftNode(),
                            )
                            .on(
                              "focus",
                              ServiceGraphPanelMessage.FocusedNode({
                                id: node.id,
                              }),
                            )
                            .on("blur", ServiceGraphPanelMessage.BlurredNode())
                            .class(
                              "absolute flex flex-col justify-between border border-l-2 bg-card px-3 py-2 text-left font-mono transition-[opacity,border-color] outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                              KIND_ACCENT[node.kind],
                              model.selected === node.id
                                ? "border-positive/80"
                                : "hover:border-foreground/40",
                              focus !== null &&
                                !connected.has(node.id) &&
                                "opacity-40",
                            )
                            .style({
                              left: `${node.x}px`,
                              top: `${node.y}px`,
                              width: `${NODE_WIDTH}px`,
                              height: `${NODE_HEIGHT}px`,
                            })
                            .children(
                              h.span
                                .class("flex items-center gap-2.5")
                                .children(
                                  h.i.class(
                                    "size-2.5 shrink-0",
                                    HEALTH_DOT[node.health],
                                  ),
                                  h.span
                                    .class(
                                      "min-w-0 flex-1 truncate text-sm text-foreground",
                                    )
                                    .children(node.label),
                                  h.span
                                    .class(
                                      "text-[10px] tracking-wider text-muted-foreground uppercase",
                                    )
                                    .children(KIND_LABEL[node.kind]),
                                ),
                              h.span
                                .class("truncate text-xs text-foreground/80")
                                .children(node.detail),
                              h.span
                                .class(
                                  "flex items-baseline justify-between gap-2 border-t border-dashed pt-1.5 text-xs text-muted-foreground tabular-nums",
                                )
                                .children(
                                  h.span
                                    .class("truncate")
                                    .children(node.caption),
                                  h.span(node.metric),
                                ),
                            ),
                        ),
                      ),
                  ),
              ),
            h.div
              .key("footer")
              .class("border-t px-4 py-2 text-xs text-muted-foreground")
              .children(
                hoveredEdge
                  ? describeEdge(hoveredEdge)
                  : focused
                    ? describeNode(focused)
                    : "Hover a node to follow its calls. Click one to keep it highlighted.",
              ),
          ],
    );
  },
});
