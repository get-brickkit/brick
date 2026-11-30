/*
 * The copy button of a code block: it copies the block's text and says so for
 * a moment.
 */
import { Command, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { Check, Copy } from "lucide";
import { icon } from "../../icons";

/** How long "Copied" stays on the button. */
const COPIED_FOR = "1500 millis";

export const DocsCopyButtonMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SucceededCopyText: {},
  FailedCopyText: {},
  CompletedWaitToReset: {},
});

/** Put text on the clipboard; a page served over plain http has no `navigator.clipboard`, so fall back to a selection. */
const writeClipboard = async (text: string): Promise<void> => {
  if (navigator.clipboard?.writeText)
    return navigator.clipboard.writeText(text);
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("copy was refused");
  } finally {
    area.remove();
  }
};

export const CopyText = Command.make(
  "CopyText",
  { args: { text: Schema.String } },
  ({ text }) =>
    Effect.tryPromise(() => writeClipboard(text)).pipe(
      Effect.match({
        onSuccess: () => DocsCopyButtonMessage.SucceededCopyText(),
        onFailure: () => DocsCopyButtonMessage.FailedCopyText(),
      }),
    ),
);

// A later copy restarts the wait, so an earlier timer cannot cut its tick short.
export const WaitToReset = Command.make("WaitToReset", { mode: "switch" }, () =>
  Effect.sleep(COPIED_FOR).pipe(
    Effect.as(DocsCopyButtonMessage.CompletedWaitToReset()),
  ),
);

export const DocsCopyButton = Html.component({
  name: "DocsCopyButton",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({
    state: Schema.Literals(["idle", "copied", "failed"]),
  }),
  message: DocsCopyButtonMessage,
  restore: false,
}).make({
  init: () => ({ state: "idle" as const }),
  update: ($, message) =>
    DocsCopyButtonMessage.match(message, {
      ClickedCopy: () => $.run(CopyText.make({ text: $.props.text })),
      SucceededCopyText: () =>
        $.evolve({ state: "copied" }).run(WaitToReset.make({})),
      FailedCopyText: () =>
        $.evolve({ state: "failed" }).run(WaitToReset.make({})),
      CompletedWaitToReset: () => $.evolve({ state: "idle" }),
    }),
  view: (h, model) =>
    h.button
      .attr("type", "button")
      .attr(
        "aria-label",
        model.state === "copied"
          ? "Copied"
          : model.state === "failed"
            ? "Copy failed"
            : "Copy code",
      )
      .attr("title", model.state === "failed" ? "Copy failed" : "Copy")
      .class(
        "absolute top-2 right-2 grid size-7 cursor-pointer place-items-center rounded-md border bg-background/80 text-muted-foreground opacity-0 outline-none transition-opacity group-hover/code:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50",
        model.state === "copied" && "opacity-100 text-positive",
        model.state === "failed" && "opacity-100 text-destructive",
      )
      .on("click", DocsCopyButtonMessage.ClickedCopy())
      .children(icon(h, model.state === "copied" ? Check : Copy, "size-3.5")),
});
