/*
 * Choose the time the request list covers by naming its start and end, for
 * when the ranges beside it are too coarse and dragging across the timeline is
 * too loose. It sets the same window a drag does.
 */
import { Command, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Popover } from "@effect/ui-kit";
import { Clock, Effect, Schema } from "effect";
import { CalendarRange, X } from "lucide";
import { formatDateTime } from "../format";
import { WindowSchema } from "../history";
import {
  PRESETS,
  presetWindow,
  toInputValue,
  windowFromInputs,
  type Preset,
} from "../time-range";
import { Button, Input, buttonClass, icon } from "../ui";

const HOUR = 3_600_000;

const Pending = Schema.NullOr(
  Schema.Literals(["open", ...PRESETS.map((preset) => preset.value)]),
);

export const TimeRangePickerMessage = UiSchema.TaggedEnum({
  RequestedOpenPicker: {},
  RequestedClosePicker: {},
  UpdatedFrom: { value: Schema.String },
  UpdatedTo: { value: Schema.String },
  PickedPreset: {
    preset: Schema.Literals(PRESETS.map((preset) => preset.value)),
  },
  // The clock was read for what a press needed it for (`pending`).
  CompletedReadClock: { now: Schema.Number },
  SubmittedRange: {},
  ClickedClear: {},
});

export const TimeRangePickerEvents = UiSchema.TaggedEnum({
  Applied: { from: Schema.Number, to: Schema.Number },
  Cleared: {},
});

/** The time now, which an `update` may not ask for itself. */
const ReadClock = Command.make("ReadClock", {}, () =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => TimeRangePickerMessage.CompletedReadClock({ now })),
  ),
);

export const TimeRangePicker = Html.component({
  name: "TimeRangePicker",
  props: Schema.Struct({
    /** The window chosen now, by this or by dragging on the timeline. */
    value: Schema.optionalKey(WindowSchema),
    historyDays: Schema.Number,
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    from: Schema.String,
    to: Schema.String,
    /** What the clock was asked for. */
    pending: Pending,
  }),
  message: TimeRangePickerMessage,
  events: TimeRangePickerEvents,
  restore: false,
}).make({
  init: () => ({ open: false, from: "", to: "", pending: null }),
  update: ($, message) =>
    TimeRangePickerMessage.match(message, {
      // Each time it opens, it starts from the window in use, or the last hour.
      RequestedOpenPicker: () =>
        $.evolve({ open: true, pending: "open" }).run(ReadClock.make({})),
      RequestedClosePicker: () => $.evolve({ open: false }),
      UpdatedFrom: ({ value }) => $.evolve({ from: value }),
      UpdatedTo: ({ value }) => $.evolve({ to: value }),
      PickedPreset: ({ preset }) =>
        $.evolve({ pending: preset }).run(ReadClock.make({})),
      CompletedReadClock: ({ now }) => {
        const pending = $.model.pending;
        if (pending === null) return $.model;
        const start =
          pending === "open"
            ? ($.props.value ?? { from: now - HOUR, to: now })
            : presetWindow(pending as Preset, now);
        return $.evolve({
          pending: null,
          from: toInputValue(start.from),
          to: toInputValue(start.to),
        });
      },
      SubmittedRange: () => {
        const checked = windowFromInputs($.model.from, $.model.to);
        return "window" in checked
          ? $.evolve({ open: false }).emit(
              TimeRangePickerEvents.Applied(checked.window),
            )
          : $.model;
      },
      ClickedClear: () => $.emit(TimeRangePickerEvents.Cleared()),
    }),
  view: (h, model) => {
    const { value, historyDays } = h.props;
    const checked = windowFromInputs(model.from, model.to);
    const problem = "problem" in checked ? checked.problem : undefined;

    return h.div.class("inline-flex items-center gap-1").children(
      Popover(h, {
        key: "popover",
        props: { open: model.open, align: "start", sideOffset: 6 },
        onEmit: {
          RequestedOpen: () => TimeRangePickerMessage.RequestedOpenPicker(),
          RequestedClose: () => TimeRangePickerMessage.RequestedClosePicker(),
          Settled: () => undefined,
        },
        view: (popover) =>
          h.div.children(
            popover
              .trigger({
                element: h.button
                  .attr("type", "button")
                  .attr("aria-label", "Choose a time range")
                  .class(buttonClass("outline"), "tabular-nums"),
              })
              .children(
                icon(h, CalendarRange),
                value
                  ? `${formatDateTime(value.from)} – ${formatDateTime(value.to)}`
                  : "Custom",
              ),
            popover.portal(h.div)?.children(
              popover.positioner(h.div.class("isolate z-50")).children(
                popover
                  .popup(
                    h.div.class(
                      "z-50 w-80 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-md outline-none",
                    ),
                  )
                  .children(
                    h.form
                      .class("flex flex-col gap-3")
                      .on("submit", TimeRangePickerMessage.SubmittedRange())
                      .children(
                        h.label
                          .class("flex flex-col gap-1 text-xs font-medium")
                          .children(
                            "From",
                            Input(h)
                              .attrs({ type: "datetime-local", step: "1" })
                              .value(model.from)
                              .on("input", ({ value: next }) =>
                                TimeRangePickerMessage.UpdatedFrom({
                                  value: next,
                                }),
                              ),
                          ),
                        h.label
                          .class("flex flex-col gap-1 text-xs font-medium")
                          .children(
                            "To",
                            Input(h)
                              .attrs({ type: "datetime-local", step: "1" })
                              .value(model.to)
                              .on("input", ({ value: next }) =>
                                TimeRangePickerMessage.UpdatedTo({
                                  value: next,
                                }),
                              ),
                          ),
                        h.div.class("flex flex-wrap gap-1.5").children(
                          PRESETS.map((preset) =>
                            Button(h, { variant: "outline", size: "xs" })
                              .key(preset.value)
                              .on(
                                "click",
                                TimeRangePickerMessage.PickedPreset({
                                  preset: preset.value,
                                }),
                              )
                              .children(preset.label),
                          ),
                        ),
                        problem
                          ? h.p
                              .attr("role", "alert")
                              .class("text-xs text-destructive")
                              .children(problem)
                          : h.p
                              .class("text-xs text-muted-foreground")
                              .children(
                                `Times are in your time zone. History keeps ${historyDays} ${historyDays === 1 ? "day" : "days"}.`,
                              ),
                        h.div.class("flex justify-end").children(
                          h.button
                            .attr("type", "submit")
                            .disabled(problem !== undefined)
                            .class(buttonClass("default"))
                            .children("Apply"),
                        ),
                      ),
                  ),
              ),
            ),
          ),
      }),
      value
        ? Button(h, { variant: "outline", size: "icon" })
            .attr("aria-label", "Clear time range")
            .on("click", TimeRangePickerMessage.ClickedClear())
            .children(icon(h, X))
        : null,
    );
  },
});
