/*
 * Filters with a count beside each value, as the log views of hosting
 * dashboards do. Each count ignores its own filter, so choosing a value shows
 * what the others would add.
 */
import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { ChevronDown, Check } from "lucide";
import { hasFilters, type LogFilters } from "../filters";
import { formatCount } from "../format";
import { LogFiltersSchema } from "../history";
import { HistoryFacetsCodec } from "../schema";
import { Button, icon } from "../ui";
import type { FacetValue, Outcome } from "../../src/dashboard-protocol";

const OUTCOMES: { value: Outcome; label: string }[] = [
  { value: "ok", label: "Succeeded" },
  { value: "client", label: "Client error (4xx)" },
  { value: "server", label: "Server error (5xx)" },
];

const SPEEDS: { label: string; minMs?: number }[] = [
  { label: "Any speed" },
  { label: "100 ms or more", minMs: 100 },
  { label: "500 ms or more", minMs: 500 },
  { label: "1 s or more", minMs: 1000 },
];

const VISIBLE_VALUES = 8;

/** The filters that list values. */
const FacetName = Schema.Literals([
  "outcomes",
  "services",
  "methods",
  "endpoints",
]);
type FacetName = typeof FacetName.Type;

export const FacetPanelMessage = UiSchema.TaggedEnum({
  ToggledSection: { title: Schema.String },
  ToggledAllValues: { title: Schema.String },
  ToggledChoice: { facet: FacetName, value: Schema.String, on: Schema.Boolean },
  // `null` is "any speed".
  PickedSpeed: { minMs: Schema.NullOr(Schema.Number) },
  ClickedClearAll: {},
});

export const FacetPanelEvents = UiSchema.TaggedEnum({
  RequestedFilters: { filters: LogFiltersSchema },
});

const FacetPanelDef = Html.component({
  name: "FacetPanel",
  props: Schema.Struct({
    facets: Schema.optionalKey(HistoryFacetsCodec),
    filters: LogFiltersSchema,
  }),
  model: Schema.Struct({
    /** Sections the user has folded away; Duration starts folded. */
    folded: Schema.Array(Schema.String),
    /** Value lists showing every value, not the first few. */
    unfolded: Schema.Array(Schema.String),
  }),
  message: FacetPanelMessage,
  events: FacetPanelEvents,
  restore: false,
});

/** Values that are counted, then any chosen ones the counts no longer include. */
const withSelected = (
  values: ReadonlyArray<FacetValue>,
  selected: ReadonlyArray<string>,
): FacetValue[] => {
  const known = new Set(values.map((item) => item.value));
  return [
    ...values,
    ...selected
      .filter((value) => !known.has(value))
      .map((value) => ({ value, count: 0 })),
  ];
};

const toggled = <T>(list: ReadonlyArray<T>, value: T, on: boolean): T[] =>
  on
    ? list.includes(value)
      ? [...list]
      : [...list, value]
    : list.filter((item) => item !== value);

const toggle = <T>(list: ReadonlyArray<T>, value: T): ReadonlyArray<T> =>
  list.includes(value)
    ? list.filter((item) => item !== value)
    : [...list, value];

type Msg = typeof FacetPanelMessage.Type;

const Section = (
  h: Html.H<Msg>,
  options: {
    title: string;
    selected: number;
    folded: boolean;
    onToggle: Msg;
    content: View.Children<Msg, never>;
  },
) =>
  h.section
    .key(options.title)
    .class("border-b py-2 last:border-b-0")
    .children(
      h.button
        .attr("type", "button")
        .attr("aria-expanded", options.folded ? "false" : "true")
        .on("click", options.onToggle)
        .class(
          "flex h-8 w-full items-center justify-between gap-2 px-3 text-sm font-medium",
        )
        .children(
          h.span
            .class("flex items-center gap-2")
            .children(
              options.title,
              options.selected > 0
                ? h.span
                    .class(
                      "rounded-full bg-foreground px-1.5 text-[10px] leading-4 text-background tabular-nums",
                    )
                    .children(String(options.selected))
                : null,
            ),
          icon(
            h,
            ChevronDown,
            options.folded
              ? "size-3.5 text-muted-foreground transition-transform -rotate-90"
              : "size-3.5 text-muted-foreground transition-transform",
          ),
        ),
      options.folded
        ? null
        : h.div.class("px-1 pb-1").children(options.content),
    );

const Choice = (
  h: Html.H<Msg>,
  options: {
    label: string;
    count: number | undefined;
    checked: boolean;
    mono?: boolean;
    onToggle: Msg;
  },
) =>
  h.label
    .class(
      "flex min-h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-muted/60",
    )
    .children(
      h.button
        .attr("type", "button")
        .attr("role", "checkbox")
        .attr("aria-checked", options.checked ? "true" : "false")
        .on("click", options.onToggle)
        .class(
          "relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-checked:border-primary aria-checked:bg-primary aria-checked:text-primary-foreground dark:bg-input/30 dark:aria-checked:bg-primary",
        )
        .children(options.checked ? icon(h, Check, "size-3.5") : null),
      h.span
        .class(
          "min-w-0 flex-1 truncate",
          options.mono && "font-mono text-xs",
          options.count === 0 && !options.checked && "text-muted-foreground",
        )
        .attr("title", options.label)
        .children(options.label),
      options.count === undefined
        ? null
        : h.span
            .class("text-xs text-muted-foreground tabular-nums")
            .children(formatCount(options.count)),
    );

export const FacetPanel = FacetPanelDef.make({
  init: () => ({ folded: ["Duration"], unfolded: [] }),
  update: ($, message) => {
    const filters = $.props.filters;
    const requested = (next: typeof filters) =>
      $.emit(FacetPanelEvents.RequestedFilters({ filters: next }));
    return FacetPanelMessage.match(message, {
      ToggledSection: ({ title }) =>
        $.evolve({ folded: toggle($.model.folded, title) }),
      ToggledAllValues: ({ title }) =>
        $.evolve({ unfolded: toggle($.model.unfolded, title) }),
      ToggledChoice: ({ facet, value, on }) =>
        facet === "outcomes"
          ? requested({
              ...filters,
              outcomes: toggled(filters.outcomes, value as Outcome, on),
            })
          : requested({
              ...filters,
              [facet]: toggled(filters[facet], value, on),
            }),
      PickedSpeed: ({ minMs }) => {
        const { minMs: _, ...rest } = filters;
        return requested(minMs === null ? rest : { ...rest, minMs });
      },
      ClickedClearAll: () =>
        requested({
          query: "",
          outcomes: [],
          methods: [],
          services: [],
          endpoints: [],
          sort: filters.sort,
        }),
    });
  },
  view: (h, model) => {
    const { facets, filters } = h.props;
    const count = (
      list: ReadonlyArray<FacetValue> | undefined,
      value: string,
    ) =>
      list?.find((item) => item.value === value)?.count ??
      (facets ? 0 : undefined);
    const folded = (title: string) => model.folded.includes(title);

    const valueList = (
      title: string,
      facet: Exclude<FacetName, "outcomes">,
      values: ReadonlyArray<FacetValue>,
      mono: boolean,
    ) => {
      const selected = filters[facet];
      const all = model.unfolded.includes(title);
      const shown = all ? values : values.slice(0, VISIBLE_VALUES);
      // A chosen value stays in view even when it falls past the cut.
      const pinned = all
        ? []
        : values
            .slice(VISIBLE_VALUES)
            .filter((item) => selected.includes(item.value));
      return [
        ...[...shown, ...pinned].map((item) =>
          Choice(h, {
            label: item.value,
            mono,
            count: item.count,
            checked: selected.includes(item.value),
            onToggle: FacetPanelMessage.ToggledChoice({
              facet,
              value: item.value,
              on: !selected.includes(item.value),
            }),
          }).key(item.value),
        ),
        values.length > VISIBLE_VALUES
          ? h.button
              .key("more")
              .attr("type", "button")
              .on("click", FacetPanelMessage.ToggledAllValues({ title }))
              .class(
                "px-2 py-1 text-xs text-muted-foreground hover:text-foreground",
              )
              .children(
                all
                  ? "Show fewer"
                  : `Show ${values.length - VISIBLE_VALUES} more`,
              )
          : null,
      ];
    };

    const facetSection = (
      title: string,
      facet: Exclude<FacetName, "outcomes">,
      counted: ReadonlyArray<FacetValue> | undefined,
      mono: boolean,
    ) =>
      (counted?.length ?? 0) > 0 || filters[facet].length > 0
        ? Section(h, {
            title,
            selected: filters[facet].length,
            folded: folded(title),
            onToggle: FacetPanelMessage.ToggledSection({ title }),
            content: valueList(
              title,
              facet,
              withSelected(counted ?? [], filters[facet]),
              mono,
            ),
          })
        : null;

    return h.div.class("border bg-card").children(
      h.div
        .class("flex h-10 items-center justify-between border-b px-3")
        .children(
          h.h2.class("text-sm font-semibold").children("Filters"),
          hasFilters(filters as LogFilters)
            ? Button(h, { variant: "ghost", size: "sm" })
                .on("click", FacetPanelMessage.ClickedClearAll())
                .children("Clear all")
            : null,
        ),
      Section(h, {
        title: "Outcome",
        selected: filters.outcomes.length,
        folded: folded("Outcome"),
        onToggle: FacetPanelMessage.ToggledSection({ title: "Outcome" }),
        content: OUTCOMES.map((item) =>
          Choice(h, {
            label: item.label,
            count: count(facets?.outcome, item.value),
            checked: filters.outcomes.includes(item.value),
            onToggle: FacetPanelMessage.ToggledChoice({
              facet: "outcomes",
              value: item.value,
              on: !filters.outcomes.includes(item.value),
            }),
          }).key(item.value),
        ),
      }),
      facetSection("Service", "services", facets?.service, false),
      facetSection("Method", "methods", facets?.method, true),
      facetSection("Route", "endpoints", facets?.endpoint, true),
      Section(h, {
        title: "Duration",
        selected: filters.minMs === undefined ? 0 : 1,
        folded: folded("Duration"),
        onToggle: FacetPanelMessage.ToggledSection({ title: "Duration" }),
        content: SPEEDS.map((item) =>
          Choice(h, {
            label: item.label,
            count: undefined,
            checked: filters.minMs === item.minMs,
            onToggle: FacetPanelMessage.PickedSpeed({
              minMs: item.minMs ?? null,
            }),
          }).key(item.label),
        ),
      }),
    );
  },
});
