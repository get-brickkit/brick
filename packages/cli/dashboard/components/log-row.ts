/*
 * One line of the Logs view: when, level, the message with the search's words
 * marked, which request and span logged it, and the actions that appear on
 * hover (copy, only this request, open it). A long message folds to three lines.
 */
import { Command, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { ArrowUpRight, Check, Copy, Crosshair } from "lucide";
import { formatTimestamp } from "../format";
import { highlight, type LogEntry } from "../logs";
import { AppRoute } from "../routes";
import { icon, type IconNode } from "../ui";
import { LogLevelLabel } from "./log-level";

/** Messages longer than this fold to three lines, with a way to open them. */
const FOLD_LENGTH = 240;

/** How long "Copied" stays on the copy button. */
const COPIED_FOR = "1200 millis";

/** `LogEntry` as a Schema, for the props of a row and the lines a pause keeps. */
export const LogEntrySchema = Schema.Struct({
  id: Schema.String,
  timeMs: Schema.Number,
  level: Schema.Literals(["debug", "info", "warn", "error"]),
  message: Schema.String,
  traceId: Schema.String,
  span: Schema.String,
  route: Schema.String,
  method: Schema.optional(Schema.String),
});
// Exactly the same fields, optional ones too (assignability both ways would let
// an optional field exist on one side only).
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export const logEntryMatches: Same<
  LogEntry,
  {
    -readonly [
      K in keyof typeof LogEntrySchema.Type
    ]: (typeof LogEntrySchema.Type)[K];
  }
> = true;

export const LogRowMessage = UiSchema.TaggedEnum({
  ClickedFold: {},
  ClickedCopy: {},
  CompletedCopyLine: {},
  FailedCopyLine: {},
  CompletedWaitBeforeResettingCopied: {},
  ClickedOnlyRequest: {},
});

export const LogRowEvents = UiSchema.TaggedEnum({
  /** The developer wants only the lines of this request. */
  RequestedRequestFilter: { traceId: Schema.String },
});

// shortcut: the clipboard is written directly, so a test cannot fake it; a
// service would, once something needs to assert on what was copied.
export const CopyLine = Command.make(
  "CopyLine",
  { args: { text: Schema.String } },
  ({ text }) =>
    Effect.tryPromise(async () => {
      if (!navigator.clipboard) throw new Error("No clipboard");
      await navigator.clipboard.writeText(text);
    }).pipe(
      Effect.match({
        onSuccess: () => LogRowMessage.CompletedCopyLine(),
        // A refused write (no permission, no secure context) shows no tick.
        onFailure: () => LogRowMessage.FailedCopyLine(),
      }),
    ),
);

// A later copy restarts the wait, so an earlier timer cannot cut its tick short.
export const WaitBeforeResettingCopied = Command.make(
  "WaitBeforeResettingCopied",
  { mode: "switch" },
  () =>
    Effect.sleep(COPIED_FOR).pipe(
      Effect.as(LogRowMessage.CompletedWaitBeforeResettingCopied()),
    ),
);

const ACTION =
  "grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 [&_svg]:size-3.5";

const LogRowDef = Html.component({
  name: "LogRow",
  props: Schema.Struct({
    entry: LogEntrySchema,
    /** The words and phrases of the search, to mark in the message. */
    terms: Schema.Array(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean, copied: Schema.Boolean }),
  message: LogRowMessage,
  events: LogRowEvents,
  restore: false,
});

export const LogRow = LogRowDef.make({
  init: () => ({ open: false, copied: false }),
  update: ($, message) =>
    LogRowMessage.match(message, {
      ClickedFold: () => $.evolve({ open: !$.model.open }),
      ClickedCopy: () => $.run(CopyLine.make({ text: $.props.entry.message })),
      CompletedCopyLine: () =>
        $.evolve({ copied: true }).run(WaitBeforeResettingCopied.make({})),
      FailedCopyLine: () => $.model,
      CompletedWaitBeforeResettingCopied: () => $.evolve({ copied: false }),
      ClickedOnlyRequest: () =>
        $.emit(
          LogRowEvents.RequestedRequestFilter({
            traceId: $.props.entry.traceId,
          }),
        ),
    }),
  view: (h, model) => {
    const { entry, terms } = h.props;
    const long =
      entry.message.length > FOLD_LENGTH ||
      entry.message.split("\n").length > 3;
    const action = (label: string, glyph: IconNode) =>
      h.button
        .attr("type", "button")
        .attr("aria-label", label)
        .attr("title", label)
        .class(ACTION)
        .children(icon(h, glyph, "size-3.5"));
    return h.div
      .class(
        "group relative grid grid-cols-[104px_44px_minmax(0,1fr)_minmax(0,200px)] items-baseline gap-3 border-b px-4 py-2 last:border-b-0 hover:bg-muted/40 max-md:grid-cols-[96px_44px_minmax(0,1fr)]",
      )
      .children(
        h.span
          .class("font-mono text-xs text-muted-foreground tabular-nums")
          .children(formatTimestamp(entry.timeMs, false)),
        LogLevelLabel(h, entry.level),
        h.div.class("min-w-0").children(
          h.div
            .class(
              "font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
              long && !model.open && "line-clamp-3",
            )
            .children(
              highlight(entry.message, [...terms]).map((part, index) =>
                part.hit
                  ? h.mark
                      .key(String(index))
                      .class(
                        "rounded-[2px] bg-amber-300/70 px-px text-inherit dark:bg-amber-400/40",
                      )
                      .children(part.text)
                  : part.text,
              ),
            ),
          long
            ? h.button
                .attr("type", "button")
                .on("click", LogRowMessage.ClickedFold())
                .class(
                  "mt-0.5 cursor-pointer text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline",
                )
                .children(model.open ? "Show less" : "Show more")
            : null,
        ),
        h.div
          .class("min-w-0 max-md:hidden")
          .children(
            h.div
              .class("truncate text-xs text-muted-foreground")
              .children(
                `${entry.method ? `${entry.method} ` : ""}${entry.route}`,
              ),
            h.div
              .class("truncate font-mono text-[11px] text-muted-foreground/70")
              .children(entry.span),
          ),
        h.div
          .class(
            "absolute top-1.5 right-2 flex items-center gap-0.5 rounded-md border bg-background p-0.5 opacity-0 shadow-xs group-focus-within:opacity-100 group-hover:opacity-100",
          )
          .children(
            action(
              model.copied ? "Copied" : "Copy this line",
              model.copied ? Check : Copy,
            )
              .key("copy")
              .on("click", LogRowMessage.ClickedCopy()),
            action("Only lines of this request", Crosshair)
              .key("only")
              .on("click", LogRowMessage.ClickedOnlyRequest()),
            // A schedule's or listener's line has no request to open.
            entry.method
              ? h.a
                  .key("open")
                  .attr(
                    "href",
                    AppRoute.Request.href({
                      params: { traceId: entry.traceId },
                    }),
                  )
                  .attr("aria-label", "Open the request")
                  .attr("title", "Open the request")
                  .class(ACTION)
                  .children(icon(h, ArrowUpRight, "size-3.5"))
              : null,
          ),
      );
  },
});
