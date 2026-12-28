import * as React from "react";

import { recorded, type RecordedRequest } from "@/lib/landing-requests";

type Name = keyof typeof recorded;

/** What the app has answered before a visitor presses anything, oldest first. */
const START: readonly Name[] = ["order", "wrong", "ship", "shippedTwice"];
const SHOWN = 6;

const buttons: readonly {
  label: string;
  send: (sent: readonly Name[]) => Name;
}[] = [
  { label: "Order 2 mugs", send: () => "order" },
  { label: 'Order "two" mugs', send: () => "wrong" },
  {
    label: "Ship the order",
    // As in the app: only an order that is new since the last time can ship.
    send: (sent) =>
      sent.lastIndexOf("order") > sent.lastIndexOf("ship")
        ? "ship"
        : "shippedTwice",
  },
];

const tone = (status: number) => (status < 400 ? "good" : "bad");

/** The run had one order, ord_7. Each new order here gets the next number. */
const numbered = (sent: readonly Name[], index: number) => {
  const orders = sent.slice(0, index + 1).filter((name) => name === "order");
  return (text: string) => text.replace("ord_7", `ord_${6 + orders.length}`);
};

function Detail({
  request,
  write,
}: {
  request: RecordedRequest;
  write: (text: string) => string;
}) {
  return (
    <div className="request-detail">
      <p>
        <code>{request.route}</code>
        <b data-tone={tone(request.status)}>{request.status}</b>
      </p>
      <dl>
        <dt>Sent</dt>
        <dd>{write(request.sent)}</dd>
        {request.steps.map((step) => (
          <React.Fragment key={step.text}>
            <dt>{step.kind}</dt>
            <dd>
              {write(step.text)}
              {step.ms && <span>{step.ms} ms</span>}
            </dd>
          </React.Fragment>
        ))}
        <dt>Answer</dt>
        <dd data-tone={tone(request.status)}>{write(request.answer)}</dd>
      </dl>
    </div>
  );
}

/** A small dashboard. A press sends a request, and a row opens one. The answers are recorded: no server runs here. */
export function RequestDemo() {
  const [sent, setSent] = React.useState<readonly Name[]>(START);
  const [open, setOpen] = React.useState(START.length - 1);
  return (
    <div className="request-demo">
      <div role="group" aria-label="Send a request">
        {buttons.map(({ label, send }) => (
          <button
            key={label}
            type="button"
            data-umami-event="dashboard-demo"
            onClick={() => {
              setSent([...sent, send(sent)]);
              setOpen(sent.length);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="request-panes">
        <ol aria-label="Requests, newest first">
          {sent
            .map((name, index) => ({ index, request: recorded[name] }))
            .slice(-SHOWN)
            .toReversed()
            .map(({ index, request }) => (
              <li key={index}>
                <button
                  type="button"
                  aria-pressed={index === open}
                  onClick={() => setOpen(index)}
                >
                  <b data-tone={tone(request.status)}>{request.status}</b>
                  <code>{request.route}</code>
                  <span>{request.ms} ms</span>
                </button>
              </li>
            ))}
        </ol>
        <Detail request={recorded[sent[open]!]} write={numbered(sent, open)} />
      </div>
    </div>
  );
}
