import type { Static, TSchema } from "@sinclair/typebox";
import type { BrickSocketSender } from "./client/socket-types";
import type { ActionErrorDefinition, ErrorBuilder } from "./types";

export {
  BrickSocketError,
  type BrickClientSocket,
  type BrickSocketClient,
  type BrickSocketConnectOptions,
  type BrickSocketHandlerError,
  type BrickSocketReconnectOptions,
  type BrickSocketSender,
  type BrickSocketStatus,
  type SocketEventArgs,
} from "./client/socket-types";

export type SocketSchemas = Record<string, TSchema>;
export type SocketPayloads<S extends SocketSchemas> = {
  [K in keyof S]: Static<S[K]>;
};
export interface BrickSocketConfig<
  I extends SocketSchemas,
  O extends SocketSchemas,
  Ctx,
  E extends Record<string, ActionErrorDefinition> = {},
> {
  name: string;
  path?: string;
  description?: string;
  input: I;
  output: O;
  /** Defaults to the upgrade request's origin. */
  allowedOrigins?: readonly string[];
  allowMissingOrigin?: boolean;
  authorize?: (params: { ctx: Ctx }) => boolean | Promise<boolean>;
  /** Rooms the connection is put in when it opens. */
  rooms?: (params: {
    ctx: Ctx;
  }) => readonly string[] | Promise<readonly string[]>;
  /** Decides each room a client asks to join. Without it, client joins are refused. */
  join?: (params: { ctx: Ctx; room: string }) => boolean | Promise<boolean>;
  /** Rooms one connection can be in at once (default 100). */
  maxRooms?: number;
  /** Keep recent emits per room so a reconnecting client gets what it missed. Off by default. */
  replay?: SocketReplay;
  /**
   * Errors handlers may raise with `error.CODE()`, as an action declares them.
   * A raised error, with a declared or standard code, reaches the client's
   * `onHandlerError` and the connection stays open; anything else a handler
   * throws, or any error deciding a join, closes it with `1011` and is logged.
   */
  errors?: E;
  handlers: {
    [K in keyof I]: (params: {
      input: Static<I[K]>;
      ctx: Ctx;
      socket: BrickSocketSender<SocketPayloads<O>>;
      error: ErrorBuilder<E>;
    }) => void | Promise<void>;
  };
  open?: (params: {
    ctx: Ctx;
    socket: BrickSocketSender<SocketPayloads<O>>;
  }) => void | Promise<void>;
  close?: (params: {
    ctx: Ctx;
    socket: BrickSocketSender<SocketPayloads<O>>;
    code: number;
    reason: string;
  }) => void | Promise<void>;
}

export interface SocketEmitOptions {
  /** A transaction handle from `runInTransaction`: send on commit, drop on rollback. */
  after?: unknown;
}
export type SocketEmitArgs<Events> = {
  [K in keyof Events & string]: [
    event: K,
    payload: Events[K],
    options?: SocketEmitOptions,
  ];
}[keyof Events & string];

/** Returned by `service.socket()`. Emits and kicks reach every process through the app's broker. */
export interface BrickSocketHandle<Output> {
  readonly name: string;
  /** Validates and serializes once, then sends to every connection in the rooms. At most once, unacknowledged. */
  emit(
    rooms: string | readonly string[],
    ...args: SocketEmitArgs<Output>
  ): void;
  /** Removes connections from a room; `also` limits it to connections also in that room. */
  kick(room: string, options?: { also?: string; reason?: string }): void;
}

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

/** Carries emits and kicks between processes. Topics are `<service>.<socket>:<room>`. */
export interface SocketBroker {
  /**
   * Sends to every subscriber of `message.topic`, in every process, this one
   * included. With `replay`, also keeps the emit and gives it a `seq`.
   */
  publish(message: SocketBrokerMessage, replay?: SocketReplay): void;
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
  /** Called once per local holder of a topic; returns its unsubscribe. */
  subscribe(
    topic: string,
    deliver: (message: SocketBrokerMessage) => void,
  ): () => void;
  /** Resolves once messages for a topic just subscribed reach this process. */
  ready?(topic: string): Promise<void>;
  close?(): void | Promise<void>;
}

export interface BrickSocketSchema {
  name: string;
  path?: string;
  description?: string;
  input: string[];
  output: string[];
  hasAuthorize: boolean;
}

export interface SocketSender {
  readonly isOpen: boolean;
  send(event: string, payload: unknown): void;
  close(): void;
}
export interface SocketSession {
  /** Server rooms, resolved from the handshake context. */
  rooms: readonly string[];
  open(socket: SocketSender): Promise<void>;
  message(event: string, data: unknown, socket: SocketSender): Promise<void>;
  join(room: string): Promise<boolean>;
  close(socket: SocketSender, code: number, reason: string): Promise<void>;
}
export interface RegisteredSocket {
  schema: BrickSocketSchema;
  input: SocketSchemas;
  output: SocketSchemas;
  /** The errors its handlers declare, for the client contract. */
  errors?: Record<string, ActionErrorDefinition>;
  allowedOrigins?: readonly string[];
  allowMissingOrigin?: boolean;
  maxRooms: number;
  replay?: SocketReplay;
  /** Brokers of the apps this socket is mounted in. */
  brokers: Set<SocketBroker>;
  handle: BrickSocketHandle<any>;
  topicPrefix: string;
  topic(room: string): string;
  connect(request: Request): Promise<SocketSession>;
  /** A plugin's deps, for a socket its setup declared. */
  deps?: Readonly<Record<string, unknown>>;
}
