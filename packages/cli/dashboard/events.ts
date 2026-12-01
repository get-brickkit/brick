/*
 * The dashboard's live data: `/api/events` as an Effect Stream. Every event is
 * decoded with the protocol's Schemas, so a malformed one is reported instead
 * of reaching a view. The stream reconnects on its own (EventSource does) and
 * says when it is connected.
 */
import { Effect, Queue, Schema, Stream } from "effect";
import {
  ROUTES,
  TELEMETRY_EVENTS,
  type DashboardSnapshot,
  type DevTelemetryEvent,
  type ExtensionBuild,
} from "../src/dashboard-protocol";
import {
  DashboardSnapshotCodec,
  DevTelemetryEventCodec,
  ExtensionBuildCodec,
} from "./schema";

/** What the stream reports, in order of arrival. */
export type DashboardEvent =
  | { readonly _tag: "Snapshot"; readonly snapshot: DashboardSnapshot }
  | { readonly _tag: "Telemetry"; readonly event: DevTelemetryEvent }
  | { readonly _tag: "Extension"; readonly build: ExtensionBuild | null }
  | { readonly _tag: "Connection"; readonly connected: boolean }
  | {
      readonly _tag: "Malformed";
      readonly name: string;
      readonly reason: string;
    };

const decodeSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DashboardSnapshotCodec),
);
const decodeTelemetry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DevTelemetryEventCodec),
);
const decodeExtension = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(ExtensionBuildCodec)),
);

/** Decode one named server-sent event's data; a bad one becomes `Malformed`. */
export const decodeEvent = (
  name: string,
  data: string,
): Effect.Effect<DashboardEvent> => {
  const malformed = (error: { readonly message: string }): DashboardEvent => ({
    _tag: "Malformed",
    name,
    reason: error.message,
  });
  if (name === "snapshot")
    return decodeSnapshot(data).pipe(
      Effect.map((snapshot): DashboardEvent => ({
        _tag: "Snapshot",
        snapshot,
      })),
      Effect.catch((error) => Effect.succeed(malformed(error))),
    );
  if (name === "extension")
    return decodeExtension(data).pipe(
      Effect.map((build): DashboardEvent => ({ _tag: "Extension", build })),
      Effect.catch((error) => Effect.succeed(malformed(error))),
    );
  return decodeTelemetry(data).pipe(
    Effect.map((event): DashboardEvent => ({ _tag: "Telemetry", event })),
    Effect.catch((error) => Effect.succeed(malformed(error))),
  );
};

interface Source {
  addEventListener(
    name: string,
    listener: (event: MessageEvent<string>) => void,
  ): void;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  /** 2 once it has given up: a response that is not an event stream, such as a peer's 502. */
  readonly readyState?: number;
  close(): void;
}

/** How long after the source gives up the stream opens it again. */
export const REOPEN_MS = 5000;
const CLOSED = 2;

/**
 * The event stream of `url`, from an EventSource (`open` is a seam for tests).
 * EventSource retries a dropped connection on its own but gives up on an
 * answer that is not an event stream; this opens it again after `REOPEN_MS`.
 * It closes the source when its consumer stops.
 */
export const eventStream = (
  url: string = ROUTES.events.path,
  open: (url: string) => Source = (target) => new EventSource(target),
): Stream.Stream<DashboardEvent> =>
  Stream.callback<DashboardEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const send = (event: DashboardEvent) => {
          Queue.offerUnsafe(queue, event);
        };
        const live: { source?: Source; timer?: ReturnType<typeof setTimeout> } =
          {};
        const connect = () => {
          const source = open(url);
          live.source = source;
          for (const name of ["snapshot", "extension", ...TELEMETRY_EVENTS])
            source.addEventListener(name, (event) =>
              // Decoding is synchronous: no service, no I/O.
              send(Effect.runSync(decodeEvent(name, event.data))),
            );
          source.onopen = () => send({ _tag: "Connection", connected: true });
          source.onerror = () => {
            send({ _tag: "Connection", connected: false });
            if (source.readyState === CLOSED)
              live.timer = setTimeout(connect, REOPEN_MS);
          };
        };
        connect();
        return live;
      }),
      (live) =>
        Effect.sync(() => {
          clearTimeout(live.timer);
          live.source?.close();
        }),
    ),
  );
