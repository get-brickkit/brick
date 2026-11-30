/*
 * Routes and services of the running app, from the architecture the app
 * reported. Counts cover the recent requests kept in memory.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import type {
  ArchitectureSnapshot,
  TraceSummary,
} from "../../src/dashboard-protocol";
import { ServiceGraphPanel } from "../components/service-graph";
import { DashboardProvider } from "../dashboard-provider";
import { Slot } from "../extension";
import { SlotContext } from "../extension-registry";
import { isFailure } from "../format";
import {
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

interface RouteRow {
  key: string;
  action: string;
  requests: number;
  failures: number;
}

/** Each HTTP action with how many of the recent requests ran it, and how many failed. */
export function routeRows(
  services: ArchitectureSnapshot["schema"]["services"],
  traces: ReadonlyArray<TraceSummary>,
): RouteRow[] {
  const rows: RouteRow[] = [];
  for (const service of services) {
    for (const action of service.actions) {
      if (!action.method || !action.path) continue;
      const key = `${action.method} ${action.path}`;
      const matching = traces.filter(
        (trace) =>
          trace.method !== undefined &&
          trace.route !== undefined &&
          `${trace.method} ${trace.route}` === key,
      );
      rows.push({
        key,
        // Labelled with the plugin that contributed it.
        action: `${service.name}.${action.name}${action.plugin ? ` · ${action.plugin}` : ""}`,
        requests: matching.length,
        failures: matching.filter(isFailure).length,
      });
    }
  }
  return rows;
}

/** Whether a listener's pattern (`order.*` or an exact name) covers an event. */
export const listensTo = (pattern: string, event: string): boolean =>
  pattern.endsWith("*")
    ? event.startsWith(pattern.slice(0, -1))
    : pattern === event;

const SectionHeading = <M>(h: Html.H<M>, text: string) =>
  h.h2
    .class(
      "mt-2 -mb-1 text-xs font-medium tracking-wider text-muted-foreground uppercase",
    )
    .children(text);

export const OverviewView = Html.component({
  name: "OverviewView",
  // What the shell knows of where the dashboard is, for the extension's slot.
  props: Schema.Struct({ context: SlotContext }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { architecture, traces } = h.reads.dashboard;
    const services = architecture?.schema.services ?? [];
    const sockets = services.flatMap((service) =>
      (service.sockets ?? []).map((socket) => ({
        ...socket,
        service: service.name,
      })),
    );
    const listeners = architecture?.schema.events?.listeners ?? [];
    const events = services.flatMap((service) =>
      (service.events ?? []).map((event) => ({
        ...event,
        service: service.name,
        fields: Object.keys(
          (event.schema as { properties?: object } | undefined)?.properties ??
            {},
        ),
        listeners: listeners
          .filter((listener) =>
            listener.on.some((pattern) => listensTo(pattern, event.name)),
          )
          .map((listener) => listener.name),
      })),
    );
    const rows = routeRows(services, traces);

    return h.div.class("flex flex-col gap-4").children(
      PageHeader(h, {
        title: "Overview",
        description:
          "Routes and services of the running app. Counts cover the recent requests kept in memory.",
      }),
      Slot(h, "overview.top", h.props.context),
      !architecture
        ? Panel(h).children(Empty(h, "Waiting for the application to start"))
        : [
            ServiceGraphPanel(h, { key: "service-graph", props: {} }),
            Panel(h)
              .key("routes")
              .children(
                rows.length === 0
                  ? Empty(h, "No HTTP routes are registered")
                  : Table(h).children(
                      TableHeader(h).children(
                        TableRow(h).children(
                          TableHead(h).class("px-4").children("Route"),
                          TableHead(h).children("Action"),
                          TableHead(h).class("text-right").children("Requests"),
                          TableHead(h)
                            .class("px-4 text-right")
                            .children("Failures"),
                        ),
                      ),
                      TableBody(h).children(
                        rows.map((row) =>
                          TableRow(h)
                            .key(row.key)
                            .children(
                              TableCell(h)
                                .class("px-4 font-mono text-xs")
                                .children(row.key),
                              TableCell(h)
                                .class("text-muted-foreground")
                                .children(row.action),
                              TableCell(h)
                                .class("text-right tabular-nums")
                                .children(String(row.requests)),
                              TableCell(h)
                                .class(
                                  "px-4 text-right tabular-nums",
                                  row.failures > 0
                                    ? "text-destructive"
                                    : "text-muted-foreground",
                                )
                                .children(String(row.failures)),
                            ),
                        ),
                      ),
                    ),
              ),
            sockets.length > 0
              ? h.div
                  .key("sockets")
                  .class("flex flex-col gap-4")
                  .children(
                    SectionHeading(h, "WebSockets"),
                    Panel(h).children(
                      Table(h).children(
                        TableHeader(h).children(
                          TableRow(h).children(
                            TableHead(h).class("px-4").children("Socket route"),
                            TableHead(h).children("Client sends"),
                            TableHead(h).children("Server sends"),
                            TableHead(h)
                              .class("px-4")
                              .children("Authorization"),
                          ),
                        ),
                        TableBody(h).children(
                          sockets.map((socket) =>
                            TableRow(h)
                              .key(`${socket.service}.${socket.name}`)
                              .children(
                                TableCell(h)
                                  .class("px-4")
                                  .children(
                                    h.div
                                      .class("font-mono text-xs")
                                      .children(
                                        `WS ${socket.path ?? socket.name}`,
                                      ),
                                    h.div
                                      .class(
                                        "mt-1 text-xs text-muted-foreground",
                                      )
                                      .children(
                                        `${socket.service}.${socket.name}`,
                                      ),
                                    socket.description
                                      ? h.div
                                          .class(
                                            "mt-1 text-xs text-muted-foreground",
                                          )
                                          .children(socket.description)
                                      : null,
                                  ),
                                TableCell(h)
                                  .class("font-mono text-xs")
                                  .children(socket.input.join(", ") || "none"),
                                TableCell(h)
                                  .class("font-mono text-xs")
                                  .children(socket.output.join(", ") || "none"),
                                TableCell(h)
                                  .class("px-4 text-muted-foreground")
                                  .children(
                                    socket.hasAuthorize
                                      ? "Checked on connect and messages"
                                      : "No authorize hook",
                                  ),
                              ),
                          ),
                        ),
                      ),
                    ),
                  )
              : null,
            events.length > 0
              ? h.div
                  .key("events")
                  .class("flex flex-col gap-4")
                  .children(
                    SectionHeading(h, "Events"),
                    Panel(h).children(
                      Table(h).children(
                        TableHeader(h).children(
                          TableRow(h).children(
                            TableHead(h).class("px-4").children("Event"),
                            TableHead(h).children("Payload"),
                            TableHead(h).class("px-4").children("Listeners"),
                          ),
                        ),
                        TableBody(h).children(
                          events.map((event) =>
                            TableRow(h)
                              .key(event.name)
                              .children(
                                TableCell(h)
                                  .class("px-4 font-mono text-xs")
                                  .children(
                                    event.name,
                                    event.plugin
                                      ? h.span
                                          .class("text-muted-foreground")
                                          .children(` · ${event.plugin}`)
                                      : null,
                                  ),
                                TableCell(h)
                                  .class("font-mono text-xs")
                                  .children(event.fields.join(", ") || "none"),
                                TableCell(h)
                                  .class("px-4 text-muted-foreground")
                                  .children(
                                    event.listeners.join(", ") || "none",
                                  ),
                              ),
                          ),
                        ),
                      ),
                    ),
                  )
              : null,
            SectionHeading(h, "Services"),
            h.div
              .key("services")
              .class(
                "grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4",
              )
              .children(
                services.map((service) =>
                  Panel(h)
                    .key(service.name)
                    .children(
                      h.div.class("flex flex-col gap-1 p-4 text-sm").children(
                        h.div.class("font-semibold").children(service.name),
                        h.div.class("text-muted-foreground").children(
                          service.databaseConfig
                            ? `${service.databaseConfig.engine} · tables: ${
                                service.databaseConfig.tables
                                  .map((table) => {
                                    const plugin =
                                      service.databaseConfig?.plugins?.[table];
                                    return plugin
                                      ? `${table} (${plugin})`
                                      : table;
                                  })
                                  .join(", ") || "none"
                              }`
                            : "No database",
                        ),
                        h.div
                          .class("text-muted-foreground")
                          .children(
                            `Resources: ${
                              (service.resources ?? [])
                                .map((item) => item.name)
                                .join(", ") || "none"
                            }`,
                          ),
                        h.div
                          .class("text-muted-foreground")
                          .children(`Actions: ${service.actions.length}`),
                        service.sockets && service.sockets.length > 0
                          ? h.div
                              .class("text-muted-foreground")
                              .children(`WebSockets: ${service.sockets.length}`)
                          : null,
                      ),
                    ),
                ),
              ),
          ],
    );
  },
});
