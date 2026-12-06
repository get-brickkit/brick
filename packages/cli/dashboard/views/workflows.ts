/*
 * The runs of an `@brickkit/effect` app's workflow engine, read from its state
 * through the dashboard: a list of runs, newest first, that can be filtered by
 * status and workflow, and one run with its payload, result or error, the
 * attempts of its activities, its completed deferreds and its clocks. Both
 * refetch every three seconds while open. Nothing here changes a run.
 */
import { Component, UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { WORKFLOW_STATUSES } from "../../src/dashboard-protocol";
import { Segmented } from "../components/segmented";
import { Fact, Step } from "../components/timeline";
import { DashboardProvider } from "../dashboard-provider";
import { formatClock, formatDateTime, formatDuration } from "../format";
import { GetWorkflowRun, ListWorkflowRuns } from "../queries/Workflows";
import { AppRoute } from "../routes";
import {
  Badge,
  Button,
  buttonClass,
  Empty,
  PageHeader,
  Panel,
  PanelTitle,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui";
import {
  runVariant,
  showJson,
  type RunAttempt,
  type RunDetail,
  type RunSummary,
} from "../workflows";

/** Runs asked for at first, and a page more for each "Show more". */
const PAGE = 50;
const ALL = "all";

const StatusFilter = Schema.Literals(["", ...WORKFLOW_STATUSES]);

export const WorkflowsViewMessage = UiSchema.TaggedEnum({
  PickedStatus: { status: Schema.String },
  PickedWorkflow: { workflow: Schema.String },
  ClickedShowMore: {},
});
type Msg = typeof WorkflowsViewMessage.Type;

const WorkflowsViewDef = Html.component({
  name: "WorkflowsView",
  props: Schema.Struct({
    /** The run in the address, `#/workflows/<id>`. */
    runId: Schema.optionalKey(Schema.String),
    /** Whether the app has served its runs since the page loaded; it stops while the app restarts. Nothing is read before it does, so an app that never does (a classic one) is not asked every three seconds. */
    served: Schema.Boolean,
  }),
  model: Schema.Struct({
    status: StatusFilter,
    /** The workflow to show; empty for all of them. */
    workflow: Schema.String,
    limit: Schema.Number,
  }),
  message: WorkflowsViewMessage,
  queries: {
    runs: {
      query: ListWorkflowRuns,
      args: ({ model, props }) =>
        props.served && props.runId === undefined
          ? {
              workflow: model.workflow,
              status: model.status,
              limit: model.limit,
            }
          : undefined,
    },
    run: {
      query: GetWorkflowRun,
      // Never show another run while this one loads.
      dropPrevious: true,
      args: ({ props }) =>
        props.served && props.runId !== undefined
          ? { id: props.runId }
          : undefined,
    },
  },
  reads: { dashboard: DashboardProvider },
  restore: false,
});

const at = (ms: number) => formatDateTime(ms, true);

/** A value, or the failure it ended in, as indented JSON in a scrolling box. */
const Json = (h: Html.H<Msg>, value: unknown): View.Content<Msg, never> =>
  h.pre
    .class(
      "max-h-80 overflow-auto p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
    )
    .children(showJson(value));

const Failure = (
  h: Html.H<Msg>,
  error: { name: string; message: string; stack?: string | undefined },
) =>
  h.div
    .class("flex flex-col gap-2 p-3 text-sm")
    .children(
      h.div
        .class("text-destructive [overflow-wrap:anywhere]")
        .children(
          h.span.class("font-semibold").children(error.name),
          `: ${error.message}`,
        ),
      error.stack
        ? h.details.children(
            h.summary
              .class("cursor-pointer text-xs text-muted-foreground")
              .children("Stack trace"),
            h.pre
              .class(
                "mt-2 max-h-80 overflow-auto border bg-muted/50 p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
              )
              .children(error.stack),
          )
        : null,
    );

/** What an attempt, deferred or the run itself ended with. */
const Outcome = (
  h: Html.H<Msg>,
  item: {
    result?: unknown;
    error?: { name: string; message: string; stack?: string | undefined };
  },
): View.Children<Msg, never> | undefined =>
  item.error
    ? [Failure(h, item.error)]
    : item.result === undefined
      ? undefined
      : [Json(h, item.result)];

const Attempt = (h: Html.H<Msg>, item: RunAttempt) =>
  Step(h, {
    tone: item.status === "completed" ? "ok" : "failed",
    title:
      item.attempt > 1 ? `${item.name} (attempt ${item.attempt})` : item.name,
    aside: `${formatClock(item.startedAt)} · ${formatDuration(item.completedAt - item.startedAt)}`,
    content: Outcome(h, item),
  });

const section = (
  h: Html.H<Msg>,
  title: string,
  body: View.Children<Msg, never>,
) => Panel(h).children(PanelTitle(h, title), body);

const Detail = (h: Html.H<Msg>, run: RunDetail) =>
  h.div.class("flex flex-col gap-4").children(
    Panel(h).children(
      Fact(h, { label: "Run", mono: true, content: [run.id] }),
      Fact(h, { label: "Started", content: [at(run.startedAt)] }),
      Fact(h, {
        label: "Finished",
        content: [
          run.completedAt === undefined ? "still running" : at(run.completedAt),
        ],
      }),
      Fact(h, {
        label: "Duration",
        content: [
          run.completedAt === undefined
            ? "running"
            : formatDuration(run.completedAt - run.startedAt),
        ],
      }),
    ),
    section(h, "Payload", [Json(h, run.payload)]),
    run.status === "running"
      ? null
      : section(
          h,
          run.error ? "Error" : "Result",
          Outcome(h, run) ?? [
            h.div
              .class("p-3 text-sm text-muted-foreground")
              .children("No result"),
          ],
        ),
    section(
      h,
      "Activities",
      run.activities.length === 0
        ? [Empty(h, "No activity has finished yet")]
        : [
            h.div
              .class("p-4")
              .children(
                run.activities.map((item) =>
                  Attempt(h, item).key(`${item.name}:${item.attempt}`),
                ),
              ),
          ],
    ),
    run.deferreds.length === 0
      ? null
      : section(h, "Deferreds", [
          h.div.class("p-4").children(
            run.deferreds.map((item) =>
              Step(h, {
                tone: item.status === "completed" ? "ok" : "failed",
                title: item.name,
                content: Outcome(h, item),
              }).key(item.name),
            ),
          ),
        ]),
    run.clocks.length === 0
      ? null
      : section(h, "Clocks", [
          h.div.class("p-4").children(
            run.clocks.map((item) =>
              Step(h, {
                tone: run.status === "running" ? "muted" : "ok",
                title: item.name,
                aside: `wakes ${at(item.wakeAt)}`,
              }).key(item.name),
            ),
          ),
        ]),
  );

const RunRow = (h: Html.H<Msg>, run: RunSummary) =>
  TableRow(h)
    .key(run.id)
    .children(
      TableCell(h).class("px-4").children(run.workflow),
      TableCell(h)
        .class("font-mono text-xs")
        .children(
          h.a
            .attr("href", AppRoute.Workflow.href({ params: { runId: run.id } }))
            .class("underline-offset-4 hover:underline")
            .children(run.id),
        ),
      TableCell(h).children(
        Badge(h, runVariant(run.status))
          .attr("title", run.error?.message)
          .children(run.status),
      ),
      TableCell(h)
        .class("text-muted-foreground tabular-nums")
        .children(at(run.startedAt)),
      TableCell(h)
        .class("text-muted-foreground tabular-nums")
        .children(at(run.completedAt ?? run.startedAt)),
    );

export const WorkflowsViewNoDeps = WorkflowsViewDef.make({
  init: () => ({ status: "", workflow: "", limit: PAGE }),
  update: ($, message) =>
    WorkflowsViewMessage.match(message, {
      // A new filter starts again from the first page.
      PickedStatus: ({ status }) =>
        $.evolve({
          status: WORKFLOW_STATUSES.find((name) => name === status) ?? "",
          limit: PAGE,
        }),
      PickedWorkflow: ({ workflow }) => $.evolve({ workflow, limit: PAGE }),
      ClickedShowMore: () => $.evolve({ limit: $.model.limit + PAGE }),
    }),
  view: (h, model) => {
    const { dashboard } = h.reads;
    const { runId, served } = h.props;
    if (!served)
      return Empty(
        h,
        "No workflow runs to show",
        "This view shows the runs of an @brickkit/effect app with a workflowEngine. A classic @brickkit/core app has no Workflows view: classic retires in 0.17. If this is an Effect app, its runs show once it is up.",
      );
    const restarting = dashboard.inspector
      ? null
      : h.div
          .class("text-sm text-muted-foreground")
          .children(
            "The app is restarting. Its runs show again once it is up.",
          );

    if (runId !== undefined) {
      const result = h.queries.run;
      const run = Option.getOrUndefined(AsyncResult.value(result));
      const loadError = Option.getOrUndefined(AsyncResult.error(result));
      return h.div.class("flex flex-col gap-4").children(
        h.a
          .attr("href", AppRoute.Workflows.href())
          .class(buttonClass("outline", "sm"), "self-start")
          .children("All runs"),
        PageHeader(h, {
          title: run?.workflow ?? "Workflow run",
          description: run ? `Run ${run.id}` : runId,
          actions: run
            ? Badge(h, runVariant(run.status)).children(run.status)
            : null,
        }),
        restarting,
        loadError
          ? h.div.class("text-sm text-destructive").children(loadError.message)
          : null,
        run === undefined
          ? loadError
            ? null
            : Panel(h).children(Empty(h, "Loading run"))
          : Detail(h, run),
      );
    }

    const result = h.queries.runs;
    const page = Option.getOrUndefined(AsyncResult.value(result));
    const loadError = Option.getOrUndefined(AsyncResult.error(result));
    const workflows = page?.workflows ?? [];
    return h.div.class("flex flex-col gap-4").children(
      PageHeader(h, {
        title: "Workflows",
        description: "Runs of the app's workflow engine, newest first",
      }),
      restarting,
      loadError
        ? h.div.class("text-sm text-destructive").children(loadError.message)
        : null,
      h.div.class("flex flex-wrap items-center gap-2").children(
        Segmented(h, {
          key: "status",
          label: "Status",
          value: model.status || ALL,
          items: [
            { value: ALL, label: "All" },
            ...WORKFLOW_STATUSES.map((status) => ({
              value: status,
              label: status,
            })),
          ],
          onPick: (value) =>
            WorkflowsViewMessage.PickedStatus({
              status: value === ALL ? "" : value,
            }),
        }),
        workflows.length === 0 && model.workflow === ""
          ? null
          : Select(h, {
              label: "Workflow",
              value: model.workflow || ALL,
              size: "sm",
              items: [
                { value: ALL, label: "All workflows" },
                ...workflows.map((name) => ({ value: name, label: name })),
              ],
              onChange: (value) =>
                value === null
                  ? undefined
                  : WorkflowsViewMessage.PickedWorkflow({
                      workflow: value === ALL ? "" : value,
                    }),
            }),
      ),
      Panel(h).children(
        page === undefined
          ? Empty(h, loadError ? "Runs did not load" : "Loading runs")
          : page.runs.length === 0
            ? Empty(
                h,
                model.status || model.workflow
                  ? "No run matches these filters"
                  : "This app has no workflow runs yet",
              )
            : [
                Table(h).children(
                  TableHeader(h).children(
                    TableRow(h).children(
                      TableHead(h).class("px-4").children("Workflow"),
                      TableHead(h).children("Run"),
                      TableHead(h).children("Status"),
                      TableHead(h).children("Started"),
                      TableHead(h).children("Updated"),
                    ),
                  ),
                  TableBody(h).children(page.runs.map((run) => RunRow(h, run))),
                ),
                page.cursor === null
                  ? null
                  : h.div
                      .class("flex justify-center border-t p-3")
                      .children(
                        Button(h, { size: "sm", variant: "outline" })
                          .on("click", WorkflowsViewMessage.ClickedShowMore())
                          .children("Show more"),
                      ),
              ],
      ),
    );
  },
});

/** The view with the queries it reads provided. */
export const WorkflowsView = WorkflowsViewNoDeps.pipe(
  Component.provide([ListWorkflowRuns.layer, GetWorkflowRun.layer]),
);
