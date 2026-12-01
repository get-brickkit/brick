/*
 * The dashboard's live state, owned by one component and shared with every
 * component below it. A view or an extension's component reads it with
 * `reads: { dashboard: DashboardProvider }` and `h.reads.dashboard`.
 *
 * It holds what `/api/events` has told the page: the snapshot (architecture,
 * API documents, docs, mode, hidden views) and the live requests, failures and
 * reloads, kept with the same rules the server keeps them with (`reduce`).
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { ROUTES, SHELL, instanceUrl } from "../src/dashboard-protocol";
import { eventStream } from "./events";
import {
  DashboardSnapshotCodec,
  DevTelemetryEventCodec,
  ExtensionBuildCodec,
} from "./schema";
import {
  DashboardStateSchema,
  initialState,
  reduce,
  reducePeer,
  type DashboardState,
} from "./state";

export const DashboardProviderMessage = UiSchema.TaggedEnum({
  ReceivedSnapshot: { snapshot: DashboardSnapshotCodec },
  ReceivedTelemetry: { event: DevTelemetryEventCodec },
  ReceivedExtension: { build: Schema.NullOr(ExtensionBuildCodec) },
  ChangedConnection: { connected: Schema.Boolean },
  ReportedMalformedEvent: { name: Schema.String, reason: Schema.String },
  ReceivedPeerSnapshot: {
    instance: Schema.String,
    snapshot: DashboardSnapshotCodec,
  },
  ReceivedPeerTelemetry: {
    instance: Schema.String,
    event: DevTelemetryEventCodec,
  },
  ChangedPeerConnection: { instance: Schema.String, connected: Schema.Boolean },
});

/**
 * The page runs the extension it was served with. When the server has built
 * another since, the page reloads to run that one. A page served without an
 * extension reloads when one appears (a plugin's).
 */
const FollowExtension = Command.make(
  "FollowExtension",
  {
    args: {
      revision: Schema.NullOr(Schema.Number),
    },
  },
  ({ revision }) =>
    Effect.sync(() => {
      const served = document
        .querySelector(SHELL.extensionMeta)
        ?.getAttribute("data-revision");
      if (revision !== null && served !== String(revision)) location.reload();
    }).pipe(Effect.as(Component.noop)),
);

/** Whether the app has an extension build the page should be running. */
const revisionOf = (build: { readonly revision: number } | null) =>
  build === null ? null : build.revision;

export const DashboardProvider = Html.component({
  name: "DashboardProvider",
  model: DashboardStateSchema,
  message: DashboardProviderMessage,
  shares: {
    value: ({ model }) => model,
    schema: DashboardStateSchema,
  },
  // Live data starts over from the stream after Back or a reload.
  restore: false,
}).make({
  init: () => initialState,
  update: ($, message) =>
    DashboardProviderMessage.match(message, {
      ReceivedSnapshot: ({ snapshot }) =>
        $.set(reduce($.model, { type: "snapshot", snapshot })).run(
          FollowExtension.make({ revision: revisionOf(snapshot.extension) }),
        ),
      ReceivedTelemetry: ({ event }) => reduce($.model, event),
      ReceivedExtension: ({ build }) =>
        $.run(FollowExtension.make({ revision: revisionOf(build) })),
      ChangedConnection: ({ connected }) =>
        reduce($.model, { type: "connection", connected }),
      ReportedMalformedEvent: ({ name, reason }) => {
        console.error(`[Brick dashboard] Malformed "${name}" event: ${reason}`);
        return $.model;
      },
      ReceivedPeerSnapshot: ({ instance, snapshot }) =>
        reducePeer($.model, instance, { type: "snapshot", snapshot }),
      ReceivedPeerTelemetry: ({ instance, event }) =>
        reducePeer($.model, instance, event),
      ChangedPeerConnection: ({ instance, connected }) =>
        reducePeer($.model, instance, { type: "connection", connected }),
    }),
  subscriptions: ({ model }) => [
    // Each peer's live requests and failures, through `/api/peers/<name>`.
    ...(model.peers ?? []).map((peer) =>
      Subscription.make("peer-events", peer, (instance) =>
        eventStream(instanceUrl(instance, ROUTES.events.path)).pipe(
          Stream.filter(
            (event) =>
              event._tag === "Snapshot" ||
              event._tag === "Telemetry" ||
              event._tag === "Connection",
          ),
          Stream.map((event) =>
            event._tag === "Snapshot"
              ? DashboardProviderMessage.ReceivedPeerSnapshot({
                  instance,
                  snapshot: event.snapshot,
                })
              : event._tag === "Telemetry"
                ? DashboardProviderMessage.ReceivedPeerTelemetry({
                    instance,
                    event: event.event,
                  })
                : DashboardProviderMessage.ChangedPeerConnection({
                    instance,
                    connected: event._tag === "Connection" && event.connected,
                  }),
          ),
        ),
      ),
    ),
    Subscription.make(
      "dashboard-events",
      eventStream().pipe(
        Stream.map((event) => {
          switch (event._tag) {
            case "Snapshot":
              return DashboardProviderMessage.ReceivedSnapshot({
                snapshot: event.snapshot,
              });
            case "Telemetry":
              return DashboardProviderMessage.ReceivedTelemetry({
                event: event.event,
              });
            case "Extension":
              return DashboardProviderMessage.ReceivedExtension({
                build: event.build,
              });
            case "Connection":
              return DashboardProviderMessage.ChangedConnection({
                connected: event.connected,
              });
            case "Malformed":
              return DashboardProviderMessage.ReportedMalformedEvent({
                name: event.name,
                reason: event.reason,
              });
          }
        }),
      ),
    ),
  ],
});

export type { DashboardState };
