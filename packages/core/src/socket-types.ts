import type { Effect } from "effect";
import type { AnySchema } from "./action";
import type { ErrorClasses } from "./errors";
import type { AnyGuarded } from "./guard";
import type { AnyHandled } from "./handler";

/** The events of one direction of a socket, each with the Schema of its payload. Payloads travel as JSON. */
export type SocketSchemas = Record<string, AnySchema>;
export type SocketPayloads<S extends SocketSchemas> = {
  [K in keyof S]: S[K]["Type"];
};
export type SocketEventArgs<Events> = {
  [K in keyof Events & string]: [event: K, payload: Events[K]];
}[keyof Events & string];

/** What an `emit` takes beside the event and its payload. */
export interface SocketEmitOptions {
  /** The `tx` of a `runInTransaction`: the emit is sent when that transaction commits, and dropped when it rolls back. Outside one it is sent at once. */
  readonly after?: unknown;
}
export type SocketEmitArgs<Events> = {
  [K in keyof Events & string]: [
    event: K,
    payload: Events[K],
    options?: SocketEmitOptions,
  ];
}[keyof Events & string];

/**
 * What a handler sends through: `send` to this connection, `emit` and `kick` to rooms, as the
 * socket's handle does. Each call is an Effect that does nothing until it runs.
 * A handler uses `socket.emit`: the handle it is declared in has no type yet inside its own declaration.
 */
export interface BrickSocketSender<Events> extends Pick<
  BrickSocketHandle<Events>,
  "emit" | "kick"
> {
  /** Locally accepts a message. Does not acknowledge remote delivery. An invalid payload or a closed socket is a defect. */
  send(...args: SocketEventArgs<Events>): Effect.Effect<void>;
  close(): Effect.Effect<void>;
  /** Names this connection for as long as it lasts, in every callback that sees it. Not sent to the client. */
  readonly id: string;
  /**
   * The rooms the connection is in now, server and client joined, read each time.
   * In `join` the room being decided is not in it yet, in `leave` the room left is
   * gone, and in `close` it holds the rooms the connection was in when it closed.
   */
  readonly rooms: ReadonlySet<string>;
}

export interface SocketReplay {
  /** Emits kept per room. */
  keep: number;
  /** How long a room's history lasts without new emits. */
  maxAgeMs: number;
}

/** The declaration of `service.socket`. Every callback returns an Effect, or is a generator that yields them, and may need the services of the app's `layer`. */
export interface SocketConfig<
  I extends SocketSchemas,
  O extends SocketSchemas,
  Ctx,
  TErrors extends ErrorClasses = readonly [],
> {
  readonly name: string;
  /** Relative to the service's route, static: `/live`. Default: the kebab-cased `name`. */
  readonly path?: string;
  readonly description?: string;
  /** Events the client sends, and the Schemas of their payloads. */
  readonly input: I;
  /** Events the server sends. */
  readonly output: O;
  /** Defaults to the upgrade request's origin. */
  readonly allowedOrigins?: readonly string[];
  /**
   * Accept an upgrade without an `Origin` header (default `true`). Browsers always send one, so such a
   * client is not a cross-site page, but a non-browser client holding a user's cookie is accepted as that
   * user. Set `false` when the socket authenticates by cookie and only browsers should connect.
   */
  readonly allowMissingOrigin?: boolean;
  /** Skips the service's middleware: the socket opens with no actor, and its `guard` decides who may join. */
  readonly public?: boolean;
  /** Fails to refuse the upgrade (403) and any later message (close 1008), with `Unauthorized` or `Forbidden`. It runs after the service's middleware, so it may read what it provides. */
  readonly guard?: (params: { ctx: Ctx }) => AnyGuarded;
  /** Rooms the connection is put in when it opens. */
  readonly rooms?: (params: { ctx: Ctx }) => AnyHandled<readonly string[]>;
  /** Decides each room a client asks to join. Without it, client joins are refused. */
  readonly join?: (params: {
    ctx: Ctx;
    room: string;
    socket: BrickSocketSender<SocketPayloads<O>>;
  }) => AnyHandled<boolean>;
  /**
   * Runs after a connection leaves a room: the client left it, or a `kick` removed it. It is
   * not called for the rooms a closing connection held (`close` sees them in `socket.rooms`).
   * `ctx` is the one the connection opened with. A failure closes the connection with `1011` and is logged.
   */
  readonly leave?: (params: {
    ctx: Ctx;
    room: string;
    socket: BrickSocketSender<SocketPayloads<O>>;
  }) => AnyHandled<void>;
  /** Rooms one connection can be in at once (default 100). */
  readonly maxRooms?: number;
  /** Keep recent emits per room so a reconnecting client gets what it missed. Off by default. */
  readonly replay?: SocketReplay;
  /**
   * Errors handlers may fail with besides the standard ones, as an action declares them.
   * A declared or standard error reaches the client's
   * `onHandlerError` and the connection stays open; anything else a handler
   * fails with, or any failure deciding a join, closes it with `1011` and is logged.
   */
  readonly errors?: TErrors;
  readonly handlers: {
    readonly [K in keyof I]: (params: {
      input: I[K]["Type"];
      ctx: Ctx;
      socket: BrickSocketSender<SocketPayloads<O>>;
    }) => AnyHandled<void>;
  };
  readonly open?: (params: {
    ctx: Ctx;
    socket: BrickSocketSender<SocketPayloads<O>>;
  }) => AnyHandled<void>;
  readonly close?: (params: {
    ctx: Ctx;
    socket: BrickSocketSender<SocketPayloads<O>>;
    code: number;
    reason: string;
  }) => AnyHandled<void>;
}

/** Returned by `service.socket()`. Emits and kicks reach every process through the app's broker. */
export interface BrickSocketHandle<Output> {
  readonly name: string;
  /** Validates and serializes once, then sends to every connection in the rooms. At most once, unacknowledged. An invalid room or payload is a defect. */
  emit(
    rooms: string | readonly string[],
    ...args: SocketEmitArgs<Output>
  ): Effect.Effect<void>;
  /** Removes connections from a room; `also` limits it to connections also in that room. */
  kick(
    room: string,
    options?: { also?: string; reason?: string },
  ): Effect.Effect<void>;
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
    deliver: (
      message:
        | SocketBrokerMessage
        | { type: "gap"; topic: string; seq: string },
    ) => void,
    replay?: SocketReplay,
  ): () => void;
  /** Resolves once messages for a topic just subscribed reach this process. */
  ready?(topic: string): Promise<void>;
  close?(): void | Promise<void>;
}

/** What a broker hands to its subscribers. */
export type SocketDelivered = Parameters<
  Parameters<SocketBroker["subscribe"]>[1]
>[0];

/** What the server knows of one connection's wire. */
export interface SocketWire {
  readonly isOpen: boolean;
  /** Names the connection, as `socket.id`. */
  readonly id: string;
  /** The names of the rooms the connection is in now, or was in when it closed. */
  readonly rooms: ReadonlySet<string>;
  /** Sends an encoded frame. Throws when the socket is closed or its buffer is full. */
  send(frame: string): void;
  close(): void;
}

/** One connection's callbacks, from its upgrade to its close. */
export interface SocketSession {
  /** Server rooms, resolved from the handshake context. */
  readonly rooms: readonly string[];
  open(wire: SocketWire): Effect.Effect<void, unknown, any>;
  /** `data` is the payload of a client frame, still JSON. */
  message(
    event: string,
    data: unknown,
    wire: SocketWire,
  ): Effect.Effect<void, unknown, any>;
  join(room: string, wire: SocketWire): Effect.Effect<boolean, unknown, any>;
  /** After the connection left `room`, which is no longer in `wire.rooms`. Absent when the socket declares no `leave`. */
  leave?(room: string, wire: SocketWire): Effect.Effect<void, unknown, any>;
  close(
    wire: SocketWire,
    code: number,
    reason: string,
  ): Effect.Effect<void, unknown, any>;
}

/** What the app records about a socket. */
export interface SocketSchema {
  readonly name: string;
  readonly path?: string | undefined;
  readonly description?: string | undefined;
  readonly input: readonly string[];
  readonly output: readonly string[];
  readonly hasAuthorize: boolean;
}

export interface RegisteredSocket {
  readonly schema: SocketSchema;
  readonly input: SocketSchemas;
  readonly output: SocketSchemas;
  /** The errors its handlers declare. */
  readonly errors?: ErrorClasses | undefined;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly allowMissingOrigin?: boolean | undefined;
  readonly maxRooms: number;
  readonly replay?: SocketReplay | undefined;
  /** Brokers of the apps this socket is mounted in. */
  readonly brokers: Set<SocketBroker>;
  readonly handle: BrickSocketHandle<any>;
  readonly topicPrefix: string;
  topic(room: string): string;
  connect(request: Request): Effect.Effect<SocketSession, unknown, any>;
}
