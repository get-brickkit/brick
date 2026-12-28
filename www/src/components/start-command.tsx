import { CheckIcon, CopyIcon, XIcon } from "@/components/icons";
import * as React from "react";

import { trackEvent } from "@/lib/analytics";
import { useCopy } from "@/lib/clipboard";
import { agentPrompt } from "@/lib/landing-content";

export const NEW_APP = "bunx @brickkit/cli new my-app";

const ways = [
  {
    id: "you",
    label: "For you",
    copies: NEW_APP,
    event: "copy-install-command",
  },
  {
    id: "agent",
    label: "For your agent",
    copies: agentPrompt,
    event: "copy-agent-prompt",
  },
] as const;

function CopyBox({ way, from }: { way: (typeof ways)[number]; from: string }) {
  const text = React.useRef<HTMLSpanElement>(null);
  const { status, copy } = useCopy(way.copies, text);
  const Icon =
    status === "copied" ? CheckIcon : status === "failed" ? XIcon : CopyIcon;
  return (
    <button
      type="button"
      className="start-box"
      aria-label={
        way.id === "you"
          ? `Copy "${NEW_APP}"`
          : "Copy the prompt for your agent"
      }
      onClick={() =>
        void copy().then((ok) => {
          if (ok) trackEvent(way.event, { location: from });
        })
      }
    >
      <i aria-hidden="true">{way.id === "you" ? "$" : ">"}</i>
      <span ref={text}>{way.copies}</span>
      <Icon aria-hidden="true" />
      <span role="status" className="sr-only">
        {status === "copied" && "Copied"}
        {status === "failed" &&
          "Copy failed. The text is selected, press Ctrl+C or Cmd+C to copy it."}
      </span>
    </button>
  );
}

/** The command for a person, or the prompt for a coding agent. */
export function StartCommand({ from }: { from: string }) {
  const [chosen, setChosen] =
    React.useState<(typeof ways)[number]["id"]>("you");
  return (
    <div className="start-command">
      <div role="group" aria-label="Who sets it up">
        {ways.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={id === chosen}
            onClick={() => setChosen(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <CopyBox
        from={from}
        key={chosen}
        way={ways.find(({ id }) => id === chosen)!}
      />
    </div>
  );
}
