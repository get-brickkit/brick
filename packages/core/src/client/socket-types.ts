import type { StandardErrorCode } from "./protocol";
import type { ActionExecutionError } from "./errors";

// What a browser needs to open a socket. Browser-safe: types and one error class.

export type SocketEventArgs<Events> = {
  [K in keyof Events & string]: [event: K, payload: Events[K]];
}[keyof Events & string];

export interface BrickSocketSender<Events> {
  /** Locally accepts a message. Does not acknowledge remote delivery. */
  send(...args: SocketEventArgs<Events>): void;
  close(): void;
}

export interface BrickSocketReconnectOptions {
  /** Default 500. */
  minDelayMs?: number;
  /** Default 30 000. */
  maxDelayMs?: number;
  /** Random spread around each delay, 0 to 1. Default 0.2. */
  jitter?: number;
}

export type BrickSocketStatus =
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed";

export interface BrickSocketConnectOptions {
  signal?: AbortSignal;
  /** Limits each opening attempt. */
  timeoutMs?: number;
  /** Called on every connect and reconnect, and after the server refused the last token; sent as the `brick.token.<token>` subprotocol. Return a fresh token: the client stops when it gets the refused one again. */
  token?: () => string | Promise<string>;
  /** On by default. `false` ends the client at the first close. */
  reconnect?: false | BrickSocketReconnectOptions;
}

export class BrickSocketError extends Error {
  /** Why the server refused the connection: the `code` of the middleware's or guard's error, such as `UNAUTHORIZED`. */
  readonly code: string | undefined;

  constructor(
    readonly kind: "connection" | "protocol" | "backpressure" | "refused",
    message: string,
    options?: ErrorOptions & { code?: string },
  ) {
    super(message, options);
    this.name = "BrickSocketError";
    this.code = options?.code;
  }
}

/** An error a socket handler failed with, a typed error of the socket or a standard one, for the message `event` it was handling. */
export type BrickSocketHandlerError<
  Input = unknown,
  Errors = {},
> = ActionExecutionError & {
  event: keyof Input & string;
  code: Extract<keyof Errors, string> | StandardErrorCode;
};

export interface BrickSocketClient<
  Input,
  Output,
  Errors = {},
> extends BrickSocketSender<Input> {
  /** Resolves on the first open; rejects if the client closes before it, with kind `refused` and a `code` when the server refused the connection. */
  readonly ready: Promise<void>;
  readonly status: BrickSocketStatus;
  onStatus(listener: (status: BrickSocketStatus) => void): () => void;
  /** After each reconnect. Messages sent while offline are not replayed. */
  onReconnect(listener: () => void): () => void;
  on<K extends keyof Output & string>(
    event: K,
    listener: (payload: Output[K]) => void,
  ): () => void;
  /** Resolves when the server accepts the room; rejects with kind `refused` otherwise. */
  join(room: string): Promise<void>;
  leave(room: string): void;
  /** The server removed this connection from a room. */
  onLeave(listener: (room: string, reason?: string) => void): () => void;
  /** Replay could not cover what this client missed in a room while away: refetch it. */
  onGap(listener: (room: string) => void): () => void;
  onError(listener: (error: BrickSocketError) => void): () => void;
  /** A handler raised a declared error for a message this client sent. The connection stays open. */
  onHandlerError(
    listener: (error: BrickSocketHandlerError<Input, Errors>) => void,
  ): () => void;
  onClose(
    listener: (info: { code: number; reason: string }) => void,
  ): () => void;
}

/** Browser metadata. Schemas retain their kinds as JSON-safe annotations. */
export interface BrickClientSocket<
  Input = unknown,
  Output = unknown,
  Errors = {},
> {
  kind: "socket";
  name: string;
  serviceName: string;
  config: { path: string };
  output: Record<string, unknown>;
  readonly __types?: { input: Input; output: Output; errors: Errors };
}
