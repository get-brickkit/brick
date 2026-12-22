import type * as Brick from "@brickkit/core";
import { loadBrickApp } from "./app-entry";
import { ConfigError } from "./config";

/** The dead deliveries as a plain table: delivery id, attempts, when, last error. */
export function formatDeadDeliveries(
  dead: Brick.DeadDelivery[],
  total: number,
): string {
  if (!dead.length) return "No dead deliveries.";
  const rows = [
    ["DELIVERY", "ATTEMPTS", "OCCURRED", "LAST ERROR"],
    ...dead.map((delivery) => [
      delivery.deliveryId,
      String(delivery.attempts),
      delivery.occurredAt,
      delivery.lastError ?? "",
    ]),
  ];
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => row[column]!.length)),
  );
  const table = rows
    .map((row) =>
      row
        .map((cell, column) =>
          column === row.length - 1 ? cell : cell.padEnd(widths[column]!),
        )
        .join("  "),
    )
    .join("\n");
  return total > dead.length
    ? `${table}\n${dead.length} of ${total} dead deliveries, newest first.`
    : table;
}

/**
 * What `brick events` runs: list the dead deliveries in the app's outbox
 * tables, or, with `retry`, put one (or `all`) back in line. The processes that
 * deliver events (`brick start`, `brick worker`) pick them up at their next poll.
 *
 * @throws When the app has no events.
 */
export async function runEventsCommand(
  entry: string,
  options: { retry?: string } = {},
): Promise<string> {
  const app = await loadBrickApp(entry);
  const events = app.events;
  if (!events)
    throw new ConfigError(
      "Brick: this app has no events. Declare a listener with service.listener({ name, on, run }).",
    );
  if (options.retry === undefined)
    return formatDeadDeliveries(
      await events.listDead(),
      (await events.counts()).dead,
    );
  const count = await events.retryDead(
    options.retry === "all" ? undefined : options.retry,
  );
  if (count === 0)
    return options.retry === "all"
      ? "No dead deliveries."
      : `No dead delivery '${options.retry}'.`;
  return `Put ${count} dead ${count === 1 ? "delivery" : "deliveries"} back in line: a process delivering events runs ${count === 1 ? "it" : "them"} at its next poll.`;
}
