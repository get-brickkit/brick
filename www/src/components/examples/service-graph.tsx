import { useId, useRef } from "react";
import type { ExampleService } from "@/lib/examples";
import { DitherShader, FillPattern, useInView } from "@/lib/dither";

const ROW = 34;
const NODE_H = 26;
const GAP = 28;
const COLUMN_GAP = 44;

const WIDTH = {
  table: 156,
  service: 150,
  item: 180,
  event: 170,
  reaction: 210,
} as const;

type Column = keyof typeof WIDTH;

interface Item {
  label: string;
  detail: string;
  kind: "resource" | "action" | "socket";
  /** The names of the actions this node stands for. */
  actions: string[];
  /** The events they emit. */
  emits: string[];
}

interface Reaction {
  label: string;
  detail: string;
  kind: "listener" | "workflow" | "schedule";
  /** The events it listens for. */
  on: string[];
}

function itemsOf(service: ExampleService): Item[] {
  const items: Item[] = service.resources.map((name) => {
    const actions = service.actions.filter((a) => a.resource === name);
    return {
      label: name,
      detail: `${actions.length} actions`,
      kind: "resource",
      actions: actions.map((a) => a.name),
      emits: [...new Set(actions.flatMap((a) => a.emits ?? []))],
    };
  });
  for (const action of service.actions) {
    if (!action.resource) {
      items.push({
        label: action.name,
        detail: action.method ?? "",
        kind: "action",
        actions: [action.name],
        emits: action.emits ?? [],
      });
    }
  }
  for (const socket of service.sockets) {
    items.push({
      label: socket.name,
      detail: "socket",
      kind: "socket",
      actions: [],
      emits: [],
    });
  }
  return items;
}

const interval = (ms: number) => {
  for (const [unit, size] of [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1000],
  ] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
};

function reactionsOf(
  service: ExampleService,
  eventIndex: Map<string, number>,
): Reaction[] {
  const first = (r: Reaction) =>
    Math.min(...r.on.map((e) => eventIndex.get(e) ?? Infinity));
  const listeners = service.listeners
    .map<Reaction>((l) => ({
      label: l.name,
      detail: l.kind === "workflow" ? "workflow" : "listener",
      kind: l.kind === "workflow" ? "workflow" : "listener",
      on: l.on,
    }))
    .sort((a, b) => first(a) - first(b));
  const schedules = service.schedules.map<Reaction>((s) => ({
    label: s.name,
    detail: s.every ? `every ${interval(s.every)}` : (s.cron ?? "schedule"),
    kind: s.kind === "workflow" ? "workflow" : "schedule",
    on: [],
  }));
  return [...listeners, ...schedules];
}

/** Events in the order of the first action that emits them, so edges cross less. */
function orderedEvents(service: ExampleService, items: Item[]) {
  const rank = (name: string) => {
    const at = items.findIndex((item) => item.emits.includes(name));
    return at < 0 ? Infinity : at;
  };
  return service.events
    .map((event) => event.name)
    .sort((a, b) => rank(a) - rank(b));
}

const shortName = (event: string) => event.slice(event.indexOf(".") + 1);

const edge = (x1: number, y1: number, x2: number, y2: number) => {
  const mid = (x1 + x2) / 2;
  return `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
};

type Tone = "plain" | "strong" | "accent";

const toneClass: Record<Tone, string> = {
  plain: "fill-card stroke-border",
  strong: "fill-card stroke-gopher-ink",
  accent: "fill-card stroke-gopher",
};

function Node({
  x,
  y,
  width,
  label,
  detail,
  tone = "plain",
}: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly label: string;
  readonly detail?: string;
  readonly tone?: Tone;
}) {
  // Monospace 11px is about 6.6px per character; leave room for the detail.
  const maxChars = Math.floor(
    (width - 20 - (detail ? detail.length * 6.2 + 8 : 0)) / 6.6,
  );
  return (
    <g transform={`translate(${x},${y})`}>
      <rect width={width} height={NODE_H} rx={6} className={toneClass[tone]} />
      <text
        x={10}
        y={NODE_H / 2}
        dominantBaseline="central"
        className="fill-foreground font-mono text-[11px]"
      >
        {label.length > maxChars ? `${label.slice(0, maxChars - 1)}…` : label}
      </text>
      {detail && (
        <text
          x={width - 10}
          y={NODE_H / 2}
          dominantBaseline="central"
          textAnchor="end"
          className="fill-muted-foreground font-mono text-[10px]"
        >
          {detail}
        </text>
      )}
    </g>
  );
}

// A quiet drift of dots, fading out at the edges so the frame has no seam.
// The dots are in the border colour, so they stay behind the labels.
const FIELD = `
float field(vec2 uv, vec2 res, float t) {
  vec2 p = vec2(uv.x * res.x / res.y, uv.y);
  float cloud = smoothstep(0.42, 0.85, fbm(p * 2.4 + vec2(t * 0.02, -t * 0.012)));
  float edge = smoothstep(0.0, 0.1, min(uv.x, 1.0 - uv.x))
             * smoothstep(0.0, 0.2, min(uv.y, 1.0 - uv.y));
  return cloud * edge * 0.3;
}
`;

const PULSE_LENGTH = 0.2;

/**
 * SVG of an architecture export: each service sits between its database tables
 * and what it exposes (resources, actions, sockets), and the events its actions
 * emit run on to the listeners and schedules that react to them. A dithered
 * pulse travels request → event → listener along the edges that carry events.
 */
export function ServiceGraph({
  services,
}: {
  readonly services: ExampleService[];
}) {
  const id = useId();
  const frame = useRef<HTMLDivElement>(null);
  const inView = useInView(frame);

  const layout = services.map((service) => {
    const items = itemsOf(service);
    const events = orderedEvents(service, items);
    const reactions = reactionsOf(
      service,
      new Map(events.map((name, i) => [name, i])),
    );
    const rows = Math.max(
      service.tables.length,
      items.length,
      events.length,
      reactions.length,
      1,
    );
    return { service, items, events, reactions, height: rows * ROW };
  });

  const present: Record<Column, boolean> = {
    table: layout.some((b) => b.service.tables.length > 0),
    service: true,
    item: layout.some((b) => b.items.length > 0),
    event: layout.some((b) => b.events.length > 0),
    reaction: layout.some((b) => b.reactions.length > 0),
  };
  const columns = (Object.keys(WIDTH) as Column[]).filter((c) => present[c]);
  const COLS = {} as Record<Column, number>;
  let cursor = 0;
  for (const column of columns) {
    COLS[column] = cursor;
    cursor += WIDTH[column] + COLUMN_GAP;
  }
  const totalWidth = cursor - COLUMN_GAP;

  const kinds = layout.flatMap((b) => b.items.map((i) => i.kind));
  const itemTitle = [
    kinds.includes("resource") && "Resources",
    kinds.includes("action") && "Actions",
    kinds.includes("socket") && "Sockets",
  ]
    .filter(Boolean)
    .join(" · ");
  const reactionTitle = layout.some((b) => b.service.schedules.length)
    ? "Listeners · schedules"
    : "Listeners";

  const blocks = layout.map((block, i) => ({
    ...block,
    y: 24 + layout.slice(0, i).reduce((sum, b) => sum + b.height + GAP, 0),
  }));
  const last = blocks.at(-1);
  const height = last ? last.y + last.height + 8 : 32;

  return (
    <figure className="overflow-x-auto rounded-lg border bg-card p-4">
      <div
        ref={frame}
        data-active={inView}
        className="graph relative mx-auto"
        style={{
          minWidth: Math.round(totalWidth * 0.85),
          maxWidth: totalWidth,
        }}
      >
        <DitherShader
          field={FIELD}
          palette={["--card", "--border"]}
          matrix="blue-noise"
          cell={3}
          stillTime={8}
          fps={20}
          className="absolute inset-0"
        />
        <svg
          viewBox={`0 0 ${totalWidth} ${height}`}
          className="relative block h-auto w-full"
          role="img"
          aria-label={`Service graph: ${services.map((s) => s.name).join(", ")}`}
        >
          <defs>
            <FillPattern
              id={`${id}-pulse`}
              fill="gradient"
              color="--gopher"
              level={0.7}
              cell={2}
            />
          </defs>
          <g className="fill-muted-foreground font-mono text-[10px] uppercase">
            {present.table && (
              <text x={COLS.table} y={10}>
                Tables
              </text>
            )}
            <text x={COLS.service} y={10}>
              Service
            </text>
            {present.item && (
              <text x={COLS.item} y={10}>
                {itemTitle}
              </text>
            )}
            {present.event && (
              <text x={COLS.event} y={10}>
                Events
              </text>
            )}
            {present.reaction && (
              <text x={COLS.reaction} y={10}>
                {reactionTitle}
              </text>
            )}
          </g>
          {blocks.map(({ service, items, events, reactions, y, height: h }) => {
            const centerY = y + h / 2;
            const rowY = (count: number, index: number) =>
              y + (h - count * ROW) / 2 + index * ROW + (ROW - NODE_H) / 2;
            const mid = (count: number, index: number) =>
              rowY(count, index) + NODE_H / 2;

            const serviceRight = COLS.service + WIDTH.service;
            const itemRight = COLS.item + WIDTH.item;
            const eventRight = COLS.event + WIDTH.event;

            const toItem = (i: number) =>
              edge(serviceRight, centerY, COLS.item, mid(items.length, i));
            const toEvent = (i: number, e: number) =>
              edge(
                itemRight,
                mid(items.length, i),
                COLS.event,
                mid(events.length, e),
              );
            const toReaction = (e: number, r: number) =>
              edge(
                eventRight,
                mid(events.length, e),
                COLS.reaction,
                mid(reactions.length, r),
              );

            // An event no action says it emits is drawn from the service, which records it.
            const orphans = events.flatMap((name, e) =>
              items.some((item) => item.emits.includes(name))
                ? []
                : [{ name, e }],
            );
            const toOrphan = (e: number) =>
              edge(serviceRight, centerY, COLS.event, mid(events.length, e));

            // One pulse per hop of each emit chain: service → action → event → listener.
            const pulses: { d: string; hop: number; chain: number }[] = [];
            let chain = 0;
            const heardBy = (name: string, e: number) =>
              reactions.flatMap((r, index) =>
                r.on.includes(name) ? [{ d: toReaction(e, index), index }] : [],
              );
            for (const { name, e } of orphans) {
              const at = chain++;
              pulses.push(
                { d: toOrphan(e), hop: 0, chain: at },
                ...heardBy(name, e).map(({ d }) => ({ d, hop: 1, chain: at })),
              );
            }
            items.forEach((item, i) => {
              for (const name of item.emits) {
                const e = events.indexOf(name);
                if (e < 0) continue;
                const at = chain++;
                pulses.push(
                  { d: toItem(i), hop: 0, chain: at },
                  { d: toEvent(i, e), hop: 1, chain: at },
                  ...heardBy(name, e).map(({ d }) => ({
                    d,
                    hop: 2,
                    chain: at,
                  })),
                );
              }
            });

            const pulsesLayer = (
              <>
                {pulses.map(({ d, hop, chain: at }, k) => (
                  <path
                    key={k}
                    d={d}
                    pathLength={1}
                    strokeDasharray={`${PULSE_LENGTH} 2`}
                    stroke={`url(#${id}-pulse)`}
                    strokeWidth={6}
                    className="graph-pulse fill-none"
                    style={{ animationDelay: `${at * 2 + hop}s` }}
                  />
                ))}
              </>
            );

            return (
              <g key={service.name}>
                {service.tables.map((table, i) => {
                  const ty = rowY(service.tables.length, i);
                  return (
                    <g key={table.name}>
                      <path
                        d={edge(
                          COLS.table + WIDTH.table,
                          ty + NODE_H / 2,
                          COLS.service,
                          centerY,
                        )}
                        className="fill-none stroke-border"
                      />
                      <Node
                        x={COLS.table}
                        y={ty}
                        width={WIDTH.table}
                        label={table.name}
                        detail={`${table.columns.length} cols`}
                      />
                    </g>
                  );
                })}
                {items.map((item, i) => (
                  <path
                    key={`edge:${item.kind}:${item.label}`}
                    d={toItem(i)}
                    className="fill-none stroke-border"
                  />
                ))}
                {items.flatMap((item, i) =>
                  item.emits.flatMap((name) => {
                    const e = events.indexOf(name);
                    return e < 0
                      ? []
                      : [
                          <path
                            key={`emit:${item.label}:${name}`}
                            d={toEvent(i, e)}
                            className="fill-none stroke-gopher/60"
                          />,
                        ];
                  }),
                )}
                {reactions.flatMap((reaction, r) =>
                  reaction.on.map((name) => (
                    <path
                      key={`hear:${reaction.label}:${name}`}
                      d={toReaction(events.indexOf(name), r)}
                      className="fill-none stroke-gopher/60"
                    />
                  )),
                )}
                {orphans.map(({ name, e }) => (
                  <path
                    key={`records:${name}`}
                    d={toOrphan(e)}
                    className="fill-none stroke-gopher/60"
                  />
                ))}
                {pulsesLayer}
                {items.map((item, i) => (
                  <Node
                    key={`${item.kind}:${item.label}`}
                    x={COLS.item}
                    y={rowY(items.length, i)}
                    width={WIDTH.item}
                    label={item.label}
                    detail={item.detail}
                    tone={item.kind === "action" ? "plain" : "strong"}
                  />
                ))}
                {events.map((name, e) => (
                  <Node
                    key={name}
                    x={COLS.event}
                    y={rowY(events.length, e)}
                    width={WIDTH.event}
                    label={shortName(name)}
                    detail="event"
                    tone="accent"
                  />
                ))}
                {reactions.map((reaction, r) => (
                  <Node
                    key={`${reaction.kind}:${reaction.label}`}
                    x={COLS.reaction}
                    y={rowY(reactions.length, r)}
                    width={WIDTH.reaction}
                    label={reaction.label}
                    detail={reaction.detail}
                    tone={reaction.kind === "workflow" ? "strong" : "plain"}
                  />
                ))}
                <Node
                  x={COLS.service}
                  y={centerY - NODE_H / 2}
                  width={WIDTH.service}
                  label={service.name}
                  detail={service.engine}
                  tone="strong"
                />
              </g>
            );
          })}
        </svg>
      </div>
    </figure>
  );
}
