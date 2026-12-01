/*
 * The app's schedules, read from its schedule table through the dashboard:
 * when each is next due, its last runs, and a button to run one now. The list
 * is the `ListSchedules` query, which refetches every three seconds while this
 * page is open.
 */
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describeSchedule } from "../../src/dashboard-protocol";
import { DashboardApi } from "../api";
import { DashboardProvider } from "../dashboard-provider";
import { formatDateTime } from "../format";
import { ListSchedules } from "../queries/Schedules";
import { runNotice, SchedulesTag, type ScheduleRunRecord } from "../schedules";
import { runsElsewhere } from "../state";
import {
  Badge,
  Button,
  Empty,
  PageHeader,
  Panel,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui";

export const SchedulesViewMessage = UiSchema.TaggedEnum({
  ClickedRunNow: { name: Schema.String },
  /** `notice` is why it did not start; `null` when it did. */
  SucceededRunSchedule: { notice: Schema.NullOr(Schema.String) },
  FailedRunSchedule: { reason: Schema.String },
});

/** Ask the dev server to run a schedule now, then read the list again. */
export class RunSchedule extends Command.Service<RunSchedule>()(
  "dashboard/RunSchedule",
  {
    args: { name: Schema.String },
    success: SchedulesViewMessage,
    invalidates: () => [SchedulesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ name }) =>
        api.runSchedule(name).pipe(
          Effect.match({
            onSuccess: (result) =>
              SchedulesViewMessage.SucceededRunSchedule({
                notice: runNotice(name, result),
              }),
            onFailure: (error) =>
              SchedulesViewMessage.FailedRunSchedule({ reason: error.message }),
          }),
        );
    }),
  );
}

const at = (iso: string | null) =>
  iso ? formatDateTime(Date.parse(iso)) : "—";

const runVariant = (run: ScheduleRunRecord) =>
  run.outcome === "failed"
    ? "destructive"
    : run.outcome === "skipped"
      ? "outline"
      : "secondary";

const SchedulesViewDef = Html.component({
  name: "SchedulesView",
  props: Schema.Struct({}),
  // Kept apart from the list's own error, so the next refresh does not wipe it.
  model: Schema.Struct({ notice: Schema.NullOr(Schema.String) }),
  message: SchedulesViewMessage,
  queries: { schedules: { query: ListSchedules, args: () => ({}) } },
  reads: { dashboard: DashboardProvider },
  restore: false,
});

export const SchedulesViewNoDeps = SchedulesViewDef.make({
  init: () => ({ notice: null }),
  update: ($, message) =>
    SchedulesViewMessage.match(message, {
      ClickedRunNow: ({ name }) => $.run(RunSchedule.make({ name })),
      SucceededRunSchedule: ({ notice }) => $.evolve({ notice }),
      FailedRunSchedule: ({ reason }) => $.evolve({ notice: reason }),
    }),
  view: (h, model) => {
    const result = h.queries.schedules;
    const schedules = Option.getOrUndefined(AsyncResult.value(result));
    const loadError = Option.getOrUndefined(AsyncResult.error(result));
    const elsewhere = runsElsewhere(h.reads.dashboard);
    return h.div.class("flex flex-col gap-4").children(
      PageHeader(h, {
        title: "Schedules",
        description: "When each schedule is next due, and its last runs",
      }),
      elsewhere === null
        ? null
        : h.p.class("text-sm text-muted-foreground").children(elsewhere),
      [loadError?.message ?? null, model.notice].map((message, index) =>
        message === null
          ? null
          : h.div
              .key(String(index))
              .class("text-sm text-destructive")
              .children(message),
      ),
      Panel(h).children(
        schedules === undefined
          ? Empty(h, loadError ? "Schedules did not load" : "Loading schedules")
          : schedules.length === 0
            ? Empty(h, "This app has no schedules")
            : Table(h).children(
                TableHeader(h).children(
                  TableRow(h).children(
                    TableHead(h).class("px-4").children("Schedule"),
                    TableHead(h).children("When"),
                    TableHead(h).children("Next run"),
                    TableHead(h).children("Last success"),
                    TableHead(h).children("Last runs"),
                    TableHead(h).class("px-4"),
                  ),
                ),
                TableBody(h).children(
                  schedules.map((schedule) =>
                    TableRow(h)
                      .key(schedule.name)
                      .children(
                        TableCell(h)
                          .class("px-4 font-mono text-xs")
                          .children(
                            schedule.name,
                            schedule.kind === "workflow"
                              ? h.span
                                  .class("text-muted-foreground")
                                  .children(" · workflow")
                              : null,
                          ),
                        TableCell(h)
                          .class("font-mono text-xs")
                          .children(describeSchedule(schedule)),
                        TableCell(h)
                          .class("tabular-nums")
                          .children(
                            schedule.running
                              ? Badge(h).children("running")
                              : !schedule.enabled
                                ? h.span
                                    .class("text-muted-foreground")
                                    .children("disabled")
                                : [
                                    at(schedule.nextRunAt),
                                    schedule.attempts > 0
                                      ? h.span
                                          .class("text-muted-foreground")
                                          .children(
                                            ` · retry ${schedule.attempts + 1}`,
                                          )
                                      : null,
                                  ],
                          ),
                        TableCell(h)
                          .class("text-muted-foreground tabular-nums")
                          .children(at(schedule.lastSuccessAt)),
                        TableCell(h).children(
                          h.div.class("flex flex-wrap gap-1").children(
                            schedule.runs.slice(0, 5).map((run) =>
                              Badge(h, runVariant(run))
                                .key(`${run.startedAt}:${run.attempt}`)
                                .attr(
                                  "title",
                                  `${run.trigger} run of ${run.slot}, try ${run.attempt}: ${run.startedAt} – ${run.finishedAt}${run.error ? `\n${run.error}` : ""}`,
                                )
                                .children(run.outcome),
                            ),
                          ),
                        ),
                        TableCell(h)
                          .class("px-4 text-right")
                          .children(
                            elsewhere !== null
                              ? null
                              : Button(h, { size: "xs", variant: "outline" })
                                  .disabled(schedule.running)
                                  .on(
                                    "click",
                                    SchedulesViewMessage.ClickedRunNow({
                                      name: schedule.name,
                                    }),
                                  )
                                  .children("Run now"),
                          ),
                      ),
                  ),
                ),
              ),
      ),
    );
  },
});

/** The view with the query and the command it runs provided. */
export const SchedulesView = SchedulesViewNoDeps.pipe(
  Component.provide([ListSchedules.layer, RunSchedule.layer]),
);
