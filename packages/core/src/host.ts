// `@brickkit/core/host`: what a platform adapter needs and an app does not.
import { Effect } from "effect";
import { DURABLE, type DurableDefinition, type DurableWork } from "./durable";
import { Events } from "./events/hub";
import {
  createApp,
  definedBy,
  hostingOf,
  type App,
  type AppNeeds,
  type AppOptions,
} from "./server";
import type { SocketBroker, SocketMount } from "./socket-host";

export { Execution } from "./events/execution";
export { RecordingHooks } from "./events/recording-hooks";
export { useDecoders, type InstallDecoder } from "./compiled-schema";
export { checkConfigs, configNames } from "./config";
export { abortable, parts } from "./byte-stream";
export { inlineType } from "./file-driver";
export type { FileDriver, FilesIn, HostedFiles } from "./file-driver";
export type { AppNeeds };

/** The workflow of a durable listener or schedule of `needsOf(app)`, without its run: a host that declares each one before the app runs registers it by this. */
export const workflowDefinition = (part: DurableWork): DurableDefinition =>
  part[DURABLE]!.definition(part.name);

/** What the app uses that a platform has to give it. */
export const needsOf = (app: App<any, any>): AppNeeds => hostingOf(app).needs;

/** The same app with some options changed, such as the `storage` that the platform keeps for it. */
export const withOptions = <ROut, TNeeds>(
  app: App<ROut, TNeeds>,
  change: (options: AppOptions) => AppOptions,
): App<ROut, TNeeds> => createApp(change(definedBy(app))).app;

// Run these through `RunningApp.run` in the fiber of the platform event, so they see its services and share no fiber
// with another event.

/** Delivers the events that are due, and runs the schedules' retries, manual runs and the runs whose process died: never a due time that is new, which is for `fireSchedule`. Succeeds with how many ran. */
export const drainDue: Effect.Effect<number, never, Events> = Events.use(
  ({ host }) => host.drain,
);

/**
 * Runs a schedule for the due time `at` that the platform's cron says it is, and
 * waits for it. The same due time never runs twice, however often the cron
 * delivers it, and a run that is going on is not overlapped: both answer `false`.
 * A run that fails is left for `drainDue` at its retry time, which `nextDueAt` tells.
 */
export const fireSchedule = (
  name: string,
  at: Date,
): Effect.Effect<boolean, never, Events> =>
  Events.use(({ host }) => host.fire(name, at));

/** When `drainDue` next has something to do: a retry that waits, a claim that can be taken over, or something due right now, which came due after the last drain looked. */
export const nextDueAt: Effect.Effect<Date | undefined, never, Events> =
  Events.use(({ host }) => host.nextAt);

/** One connection of a server that is not Bun's, as the app's sockets use it. */
export interface HostSocket {
  /** What `upgrade` was given. */
  readonly data: any;
  readonly readyState: number;
  /** Returns 0 when the frame was dropped. */
  send(frame: string | ArrayBufferView | ArrayBuffer): number;
  close(code?: number, reason?: string): void;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  isSubscribed(topic: string): boolean;
}

/** A server that is not Bun's, as the app's sockets use it. */
export interface HostSocketServer {
  /**
   * Accepts the connection, and calls `open` with its `HostSocket`. With
   * `refusal`, `open` only closes it with that code and reason, so a server
   * whose connections cost something may do so itself, without calling `open`.
   */
  upgrade(
    request: Request,
    options: {
      readonly data: any;
      readonly headers?: HeadersInit;
      readonly refusal?: { readonly code: number; readonly reason: string };
    },
  ): boolean;
  /** Sends to every connection that subscribed to `topic`. */
  publish(topic: string, frame: string): void;
}

/** The app's sockets, for a server that is not Bun's. */
export interface HostSockets {
  /** Whether `request` asks for one of the app's sockets. */
  matches(request: Request): boolean;
  /** Checks the request and has `server` accept it. A `Response` is a refusal. */
  upgrade(
    request: Request,
    server: HostSocketServer,
  ): Promise<Response | undefined>;
  open(socket: HostSocket): void | Promise<void>;
  message(socket: HostSocket, value: string | Uint8Array): void;
  close(socket: HostSocket, code: number, reason: string): void;
  /** The broker of the app, which its connections listen to. */
  readonly broker: SocketBroker;
}

/** The sockets of the app that runs: `socketsOf(running.app)`. `undefined` when it declares none, also with a `sockets` setting. */
export const socketsOf = (app: App<any, any>): HostSockets | undefined => {
  const mount: SocketMount | undefined = hostingOf(app).sockets;
  return (
    mount && {
      broker: mount.broker,
      matches: mount.matches,
      upgrade: (request, server) => mount.upgrade(request, server as never),
      open: (socket) => mount.websocket.open!(socket as never),
      message: (socket, value) =>
        void mount.websocket.message!(socket as never, value as string),
      close: (socket, code, reason) =>
        void mount.websocket.close!(socket as never, code, reason),
    }
  );
};
export type {
  SocketBroker,
  SocketBrokerMessage,
  SocketDelivered,
  SocketReplay,
} from "./socket-host";
