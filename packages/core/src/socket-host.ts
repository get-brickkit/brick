// What core knows of sockets, which `@brickkit/sockets` adds to an app: the app's own setting, and the shapes that
// the server and a host use. No code of the sockets is here.
import { Context, type Effect, type Exit } from "effect";
import type { AnySchema } from "./action";
import type { ConfigProblem } from "./config";
import type { ErrorClasses } from "./errors";
import type { TellFailure } from "./failures";
import type { SocketCore } from "./socket-core";

export interface SocketReplay {
  /** Emits kept per room. */
  keep: number;
  /** How long a room's history lasts without new emits. */
  maxAgeMs: number;
}

export type SocketBrokerMessage =
  /** `seq` is set by the broker for sockets with replay: `<number>-<number>`, rising per room. */
  | { type: "emit"; topic: string; frame: string; seq?: string }
  | { type: "kick"; topic: string; also?: string; reason?: string };

/** Carries emits and kicks between processes. Topics are `<service>.<socket>:<room>`; they are part of the wire, so a broker written for 0.16 fits. */
export interface SocketBroker {
  /**
   * Sends to every subscriber of `message.topic`, in every process, this one
   * included. With `replay`, also keeps the emit and gives it a `seq`. An `emit`
   * waits for a promise it returns, so emits made one after the other arrive so.
   */
  publish(
    message: SocketBrokerMessage,
    replay?: SocketReplay,
  ): void | Promise<void>;
  /** The current position of a room, below every later `seq`. Needed for replay. */
  head?(topic: string): string | Promise<string>;
  /** Kept emits after `since`, or undefined when the history no longer covers it. Needed for replay. */
  history?(
    topic: string,
    since: string,
    replay: SocketReplay,
  ):
    | SocketBrokerMessage[]
    | undefined
    | Promise<SocketBrokerMessage[] | undefined>;
  /**
   * Called once per local holder of a topic; returns its unsubscribe. With
   * `replay`, a broker that lost messages, such as over a dropped connection,
   * delivers them late but in order, or a `gap` when it no longer has them:
   * `seq` is the room's position after it, and the clients fetch their state again.
   */
  subscribe(
    topic: string,
    deliver: (message: SocketDelivered) => void,
    replay?: SocketReplay,
  ): () => void;
  /** Resolves once messages for a topic just subscribed reach this process. */
  ready?(topic: string): Promise<void>;
  close?(): void | Promise<void>;
}

/** What a broker hands to its subscribers. */
export type SocketDelivered =
  | SocketBrokerMessage
  | { type: "gap"; topic: string; seq: string };

/** `Brick.App({ sockets })`. */
export interface SocketsOptions {
  /** Carries emits and kicks between processes (default: `localBroker()`, this process only). */
  broker?: SocketBroker;
  /** Signs replay sequences, so they hold across processes and restarts (default: random per process). */
  secret?: string;
}

/**
 * The broker of the running app, which `emit` and `kick` publish to: another app
 * in the process that serves the same service keeps its connections to itself.
 *
 * @internal
 */
export class AppBroker extends Context.Service<AppBroker, SocketBroker>()(
  "@brickkit/core/AppBroker",
) {}

/** The broker of an app without sockets: nobody in it is in a room. */
export const noBroker: SocketBroker = {
  publish() {},
  subscribe: () => () => {},
};

// Marks on a broker, which another copy of a package reads too. A mark names the broker it was put on, so one that is
// built on another, by inheritance or with a proxy, is not taken for it.
/** Set by `localBroker()`, whose emits stay in their process: the broker. */
export const LOCAL_BROKER: unique symbol = Symbol.for(
  "brickkit.core.local-broker",
) as never;
/** Set by `redisBroker()`: a `RedisMark`. */
export const REDIS_BROKER: unique symbol = Symbol.for(
  "brickkit.core.redis-broker",
) as never;

export interface RedisMark {
  readonly broker: SocketBroker;
  /** Tells the broker the address that its `Config` holds, once an app that uses it runs. */
  readonly settle: Effect.Effect<void, ConfigProblem>;
}

export const isLocalBroker = (broker: SocketBroker): boolean =>
  (broker as { [LOCAL_BROKER]?: unknown })[LOCAL_BROKER] === broker;

const redisMark = (broker: SocketBroker) =>
  (broker as { [REDIS_BROKER]?: RedisMark })[REDIS_BROKER];

export const isRedisBroker = (broker: SocketBroker): boolean =>
  redisMark(broker)?.broker === broker;

/** Of a broker that is built on one of `redisBroker()` too: its connection is that one's. */
export const settleOf = (
  broker: SocketBroker,
): Effect.Effect<void, ConfigProblem> | undefined => redisMark(broker)?.settle;

/** What the app records about a socket. */
export interface SocketSchema {
  readonly name: string;
  readonly path?: string | undefined;
  readonly description?: string | undefined;
  readonly input: readonly string[];
  readonly output: readonly string[];
  readonly hasAuthorize: boolean;
}

/** One typed socket of an app, at the path it is served on. */
export interface DescribedSocket {
  readonly service: string;
  readonly path: string;
  readonly schema: SocketSchema;
  readonly input: Readonly<Record<string, AnySchema>>;
  readonly output: Readonly<Record<string, AnySchema>>;
  /** The errors its handlers declare. */
  readonly errors?: ErrorClasses | undefined;
}

/** What `app.rawSockets()` answers. */
export interface RawSocketStats {
  draining: boolean;
  live: number;
  max?: number;
  routes: {
    service: string;
    name: string;
    path: string;
    live: number;
    max?: number;
  }[];
}

/** Runs an Effect in the app's runtime. */
export type SocketRunner = <A, E>(
  effect: Effect.Effect<A, E, any>,
) => Promise<Exit.Exit<A, E>>;

/** The raw sockets of a mounted app, which `app.drain()` and `app.rawSockets()` read. */
export interface RawSocketAccess {
  /** Every raw route's path. */
  readonly rawPaths: readonly string[];
  drain(timeoutMs?: number): Promise<void>;
  stats(): RawSocketStats;
}

/** What an app without raw sockets answers. */
export function noRawSockets(): RawSocketAccess {
  let draining = false;
  return {
    rawPaths: [],
    drain: async () => {
      draining = true;
    },
    stats: () => ({ draining, live: 0, routes: [] }),
  };
}

/** One connection, as the app's sockets use it: Bun's own, or what a server of another runtime makes. */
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

/** A server, as the app's sockets use it: Bun's own, or one of another runtime. */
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

/** What `app.listen`, and a host's server, serve the sockets with. */
export interface SocketMount extends RawSocketAccess {
  /** The broker of the app. */
  readonly broker: SocketBroker;
  /** Whether `request` asks to upgrade to one of the app's sockets. */
  matches(request: Request): boolean;
  /** Upgrades the request with `server`, or answers why it can't be. Resolves to `undefined` once upgraded, as `Bun.serve` requires. */
  upgrade(
    request: Request,
    server: HostSocketServer,
  ): Promise<Response | undefined>;
  /** The handlers of the connections, as `Bun.serve` takes them. */
  readonly websocket: {
    readonly maxPayloadLength?: number;
    readonly backpressureLimit?: number;
    readonly closeOnBackpressureLimit?: boolean;
    open?(socket: HostSocket): void | Promise<void>;
    message?(socket: HostSocket, value: string | Buffer): void | Promise<void>;
    close?(
      socket: HostSocket,
      code: number,
      reason: string,
    ): void | Promise<void>;
  };
  dispose(): Promise<void>;
}

/** The sockets an app declared, which the server mounts. */
export interface AppSockets {
  /** The typed sockets, as `definition.sockets` and the client contract list them. */
  describe(prefix: string): readonly DescribedSocket[];
  /** The broker of an app that names none. */
  localBroker(): SocketBroker;
  /**
   * @throws When two sockets share a route, a socket shares one with another route,
   * or a socket has replay and the broker has no history.
   */
  mount(options: {
    readonly prefix: string;
    readonly routes: readonly { method: string; path: string }[];
    readonly run: SocketRunner;
    readonly tell: TellFailure;
    readonly telemetry: boolean;
    readonly drainTimeoutMs: number;
    readonly broker: SocketBroker;
    readonly sockets?: SocketsOptions | undefined;
    /** The pipeline of the copy of core that serves the app. */
    readonly core: SocketCore;
  }): SocketMount;
}
