import { codeOf, isRefusal, statusOf, type ErrorClasses } from "./errors";
import { runGuard } from "./guard";
import { Context, Data, Effect, Option } from "effect";
import { handler, type AnyHandled } from "./handler";
import { kebabCase } from "./routes";
import { onTransactionCommit } from "./events/transaction";
import { refuseInSocket } from "./sensitive";
import { socketCodecs } from "./socket-schema";
import {
  SOCKET_MAX_BYTES,
  byteLength,
  isControlEvent,
  isSocketRoom,
  replayHeadroom,
} from "./client/protocol";
import type {
  BrickSocketHandle,
  BrickSocketSender,
  RegisteredSocket,
  SocketBroker,
  SocketBrokerMessage,
  SocketConfig,
  SocketSchemas,
  SocketWire,
} from "./socket-types";

/** A socket refused the call: the upgrade, a message, or a join with a bad room. An open connection is closed with 1008. */
export class SocketDenied extends Data.TaggedError("SocketDenied")<{
  /** The refusal of the middleware or the guard. */
  readonly refusal?: { readonly status: number; readonly code: string };
}> {}

/**
 * The broker of the running app, which `emit` and `kick` publish to: another app
 * in the process that serves the same service keeps its connections to itself.
 *
 * @internal
 */
export class AppBroker extends Context.Service<AppBroker, SocketBroker>()(
  "@brickkit/core/AppBroker",
) {}

const local = new WeakSet<SocketBroker>();

/** Whether `localBroker()` made `broker`, so an emit stays in its process. */
export const isLocalBroker = (broker: SocketBroker): boolean =>
  local.has(broker);

/** Delivers within this process. The default broker of every app. */
export function localBroker(): SocketBroker {
  const topics = new Map<string, Set<(message: SocketBrokerMessage) => void>>();
  // Replay history: one rising counter per process, prefixed with its start so a restart reads as a gap.
  const epoch = Date.now();
  let counter = 0;
  /** Rooms dropped from `kept` once idle, at counter values up to this. */
  let swept = 0;
  const kept = new Map<
    string,
    {
      entries: { n: number; at: number; message: SocketBrokerMessage }[];
      /** The highest n no longer kept. */
      trimmed: number;
      maxAgeMs: number;
    }
  >();
  const prune = (names: Iterable<string>) => {
    for (const topic of names) {
      const room = kept.get(topic);
      if (!room) continue;
      const oldest = Date.now() - room.maxAgeMs;
      while (room.entries[0] && room.entries[0].at < oldest)
        room.trimmed = room.entries.shift()!.n;
      if (!room.entries.length) {
        kept.delete(topic);
        swept = counter;
      }
    }
  };
  const broker: SocketBroker = {
    publish(message, replay) {
      if (message.type === "emit" && replay) {
        const n = ++counter;
        message = { ...message, seq: `${epoch}-${n}` };
        const room = kept.get(message.topic) ?? {
          entries: [],
          trimmed: swept,
          maxAgeMs: replay.maxAgeMs,
        };
        kept.set(message.topic, room);
        room.entries.push({ n, at: Date.now(), message });
        if (room.entries.length > replay.keep)
          room.trimmed = room.entries.shift()!.n;
        // shortcut: idle rooms are swept every 1000 emits, not on a timer; fine while emits keep coming.
        if (n % 1000 === 0) prune([...kept.keys()]);
      }
      for (const deliver of topics.get(message.topic) ?? []) deliver(message);
    },
    head: () => `${epoch}-${counter}`,
    history(topic, since) {
      const [from, n] = since.split("-").map(Number) as [number, number];
      if (from !== epoch || n > counter) return undefined;
      prune([topic]);
      const room = kept.get(topic);
      if (!room) return n >= swept ? [] : undefined;
      if (n < room.trimmed) return undefined;
      return room.entries
        .filter((entry) => entry.n > n)
        .map((entry) => entry.message);
    },
    subscribe(topic, deliver) {
      const listeners = topics.get(topic) ?? new Set();
      listeners.add(deliver);
      topics.set(topic, listeners);
      return () => {
        listeners.delete(deliver);
        if (!listeners.size) topics.delete(topic);
      };
    },
  };
  local.add(broker);
  return broker;
}

/** Refuses a socket `name` or `path` that cannot be a route. */
export function checkSocketRoute(config: {
  readonly name: string;
  readonly path?: string | undefined;
}): void {
  if (
    !config.name ||
    config.name.split(".").some((part) => !/^[a-zA-Z_][\w-]*$/.test(part))
  )
    throw new Error("Invalid socket name");
  if (
    config.path !== undefined &&
    (!config.path.startsWith("/") ||
      /[?#*]/.test(config.path) ||
      config.path.split("/").some((segment) => segment.startsWith(":")))
  )
    throw new Error(
      "Socket path must be a static route (relative to its service) without a query or fragment",
    );
}

/**
 * The socket a service declares. `resolve` builds the `ctx` of a request, and
 * runs again before every message so each one sees fresh identity.
 */
export function defineServiceSocket<
  I extends SocketSchemas,
  O extends SocketSchemas,
  Ctx,
  TErrors extends ErrorClasses,
>(
  service: string,
  config: SocketConfig<I, O, Ctx, TErrors>,
  resolve: (request: Request) => Effect.Effect<Ctx, unknown, any>,
  /** Whether the service's middleware protects it. */
  guarded = false,
): RegisteredSocket {
  checkSocketRoute(config);
  const input = Object.freeze({ ...config.input });
  const output = Object.freeze({ ...config.output });
  const declared: Record<string, (params: any) => AnyHandled<void>> = {
    ...config.handlers,
  };
  if (
    Object.keys(input).length !== Object.keys(declared).length ||
    Object.keys(input).some(
      (key) =>
        !Object.hasOwn(declared, key) || typeof declared[key] !== "function",
    )
  )
    throw new Error("Every socket input event needs exactly one handler");
  // A generator callback runs as `Effect.fn("<service>.<socket>.<callback>")`.
  const traced = <F extends (...args: any[]) => unknown>(
    callback: string,
    fn: F | undefined,
  ) => fn && handler(`${service}.${config.name}.${callback}`, fn);
  const handlers = Object.fromEntries(
    Object.entries(declared).map(([event, fn]) => [
      event,
      handler(`${service}.${config.name}.${event}`, fn),
    ]),
  );
  const guard = traced("guard", config.guard);
  const rooms = traced("rooms", config.rooms);
  const join = traced("join", config.join);
  const open = traced("open", config.open);
  const leave = traced("leave", config.leave);
  const close = traced("close", config.close);
  if ([...Object.keys(input), ...Object.keys(output)].some(isControlEvent))
    throw new Error("Socket event names starting with $ are reserved");
  for (const [event, schema] of [input, output].flatMap((schemas) =>
    Object.entries<SocketSchemas[string]>(schemas),
  )) {
    refuseInSocket(
      `Socket '${config.name}' of service "${service}": event "${event}"`,
      schema,
    );
  }
  const maxRooms = config.maxRooms ?? 100;
  if (!Number.isInteger(maxRooms) || maxRooms < 1)
    throw new Error("Socket maxRooms must be a positive integer");
  const replay = config.replay && { ...config.replay };
  if (
    replay &&
    !(
      Number.isInteger(replay.keep) &&
      replay.keep > 0 &&
      replay.maxAgeMs > 0 &&
      Number.isFinite(replay.maxAgeMs)
    )
  )
    throw new Error(
      "Socket replay needs a positive integer keep and a positive finite maxAgeMs",
    );
  const inputs = socketCodecs(input);
  const outputs = socketCodecs(output);
  const typed = (wire: SocketWire): BrickSocketSender<any> => ({
    id: wire.id,
    get rooms() {
      return wire.rooms;
    },
    emit: handle.emit,
    kick: handle.kick,
    send: (event, payload) =>
      Effect.map(outputs.frame(event, payload), (frame) => wire.send(frame)),
    close: () => Effect.sync(() => wire.close()),
  });
  // A refusal of the middleware or the guard denies the connection or the message.
  const context = (request: Request) =>
    Effect.gen(function* () {
      const ctx = yield* resolve(request);
      if (guard)
        yield* runGuard(
          `Service "${service}" socket '${config.name}'`,
          guard({ ctx }),
        );
      return ctx;
    }).pipe(
      // A refusal ends the upgrade or closes 1008 whichever error class the middleware declared with a 401 or 403.
      Effect.mapError((error) =>
        isRefusal(error)
          ? new SocketDenied({
              refusal: { status: statusOf(error), code: codeOf(error) },
            })
          : error,
      ),
    );
  const topicPrefix = `${service}.${config.name}:`;
  const topic = (room: string) => {
    if (!isSocketRoom(room)) throw new Error(`Invalid socket room: ${room}`);
    return topicPrefix + room;
  };
  const brokers = new Set<SocketBroker>();
  /** Sends to the running app's connections. Code that runs in no app reaches every app that mounted the socket. */
  const publish = (messages: SocketBrokerMessage[]) =>
    Effect.flatMap(Effect.serviceOption(AppBroker), (own) =>
      Effect.suspend(() => {
        const sent: Promise<void>[] = [];
        for (const broker of Option.isSome(own) ? [own.value] : brokers)
          for (const message of messages) {
            const result = broker.publish(message, replay);
            if (result) sent.push(result);
          }
        return sent.length
          ? Effect.asVoid(Effect.promise(() => Promise.all(sent)))
          : Effect.void;
      }),
    );
  const handle: BrickSocketHandle<any> = {
    name: config.name,
    emit: (rooms, event, payload, options) =>
      Effect.gen(function* () {
        const unique = [
          ...new Set(typeof rooms === "string" ? [rooms] : rooms),
        ];
        const topics = unique.map(topic);
        const frame = yield* outputs.frame(event, payload);
        // Room and sequence are added to each replayed frame on delivery.
        if (
          replay &&
          unique.some(
            (room) =>
              byteLength(frame) + replayHeadroom(room) > SOCKET_MAX_BYTES,
          )
        )
          return yield* Effect.die(new Error("Socket output too large"));
        const send = publish(
          topics.map((topic) => ({ type: "emit", topic, frame })),
        );
        yield* options?.after === undefined ? send : onTransactionCommit(send);
      }),
    kick: (room, options = {}) =>
      Effect.suspend(() =>
        publish([
          {
            type: "kick",
            topic: topic(room),
            ...(options.also !== undefined
              ? { also: topic(options.also) }
              : {}),
            ...(options.reason !== undefined ? { reason: options.reason } : {}),
          },
        ]),
      ),
  };
  return {
    schema: {
      name: config.name,
      path: config.path,
      description: config.description,
      input: Object.keys(input),
      output: Object.keys(output),
      hasAuthorize: guarded || !!config.guard,
    },
    input,
    output,
    errors: config.errors && [...config.errors],
    allowedOrigins: config.allowedOrigins && [...config.allowedOrigins],
    allowMissingOrigin: config.allowMissingOrigin,
    maxRooms,
    replay,
    brokers,
    topicPrefix,
    topic,
    handle,
    connect: (request) =>
      Effect.gen(function* () {
        const initial = yield* context(request);
        const initialRooms = [
          ...new Set(rooms ? yield* rooms({ ctx: initial }) : []),
        ];
        initialRooms.forEach(topic);
        if (initialRooms.length > maxRooms)
          return yield* Effect.die(new Error("Too many socket rooms"));
        return {
          rooms: initialRooms,
          open: (wire) =>
            open ? open({ ctx: initial, socket: typed(wire) }) : Effect.void,
          message: (event, data, wire) =>
            Effect.gen(function* () {
              const payload = yield* inputs
                .decode(event, data)
                .pipe(Effect.mapError(() => new SocketDenied({})));
              const ctx = yield* context(request);
              if (!wire.isOpen) return;
              // The event was decoded above, so it has a handler.
              yield* handlers[event]!({
                input: payload,
                ctx,
                socket: typed(wire),
              });
            }),
          join: (room, wire) =>
            Effect.gen(function* () {
              const ctx = yield* context(request);
              return join
                ? yield* join({ ctx, room, socket: typed(wire) })
                : false;
            }),
          ...(leave && {
            leave: (room: string, wire: SocketWire) =>
              leave({ ctx: initial, room, socket: typed(wire) }),
          }),
          close: (wire, code, reason) =>
            close
              ? close({
                  ctx: initial,
                  socket: typed(wire),
                  code,
                  reason,
                })
              : Effect.void,
        };
      }),
  };
}

/** The route of a socket: `${prefix}/${service}/${socket}`; an explicit path is relative to the service. */
export function socketPath(
  prefix: string,
  service: string,
  {
    schema: { name, path },
  }: { schema: { name: string; path?: string | undefined } },
): string {
  const base = `${prefix.replace(/\/$/, "")}/${kebabCase(service)}`;
  return path === undefined
    ? `${base}/${kebabCase(name)}`
    : `${base}${path === "/" ? "" : path}`;
}
