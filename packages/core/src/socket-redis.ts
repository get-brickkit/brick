import { Effect } from "effect";
import {
  holdConfigs,
  readSetting,
  type ConfigProblem,
  type Setting,
} from "./config";
import { splitSeq } from "./socket-protocol";
import type {
  SocketBroker,
  SocketBrokerMessage,
  SocketDelivered,
  SocketReplay,
} from "./socket-types";

/** Orders two sequences, signed or not. */
function compareSocketSeq(a: string, b: string): number {
  const [a1, a2] = splitSeq(a)[0].split("-").map(BigInt) as [bigint, bigint];
  const [b1, b2] = splitSeq(b)[0].split("-").map(BigInt) as [bigint, bigint];
  if (a1 !== b1) return a1 > b1 ? 1 : -1;
  return a2 === b2 ? 0 : a2 > b2 ? 1 : -1;
}

// From the global, as @types/bun doesn't export RedisClient from "bun" for the .d.ts build.
type RedisClient = InstanceType<typeof Bun.RedisClient>;

export interface RedisBrokerOptions {
  /** The address, or a `Config` of it, checked when the app starts. Defaults to `REDIS_URL`, then `redis://localhost:6379`. */
  url?: Setting;
  /** Emits held while Redis is unreachable; older ones are dropped. Default 1000. */
  queue?: number;
}

/** Tells a broker the address its `Config` holds, once an app that uses it runs. */
const settle = new WeakMap<SocketBroker, Effect.Effect<void, ConfigProblem>>();
export const settleBroker = (broker: SocketBroker) =>
  settle.get(broker) ?? Effect.void;

/** A topic that this process holds. */
interface Room {
  readonly topic: string;
  readonly replay: SocketReplay | undefined;
  readonly listeners: Set<(message: SocketDelivered) => void>;
  /** With replay, the last sequence that reached this process, or where the room was when it was subscribed. */
  last?: string;
  /** What arrives while the emits missed over a dropped connection are read, for after them. */
  waiting?: SocketBrokerMessage[] | undefined;
}

/**
 * Keeps an emit and publishes it with its sequence, in one step. In two, another
 * process could publish a later one first, and a client drops what comes after
 * a sequence it has seen.
 */
const KEEP_AND_PUBLISH = `local seq = redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[1], '*', 'm', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return redis.call('PUBLISH', ARGV[4], string.sub(ARGV[5], 1, -2) .. ',"seq":"' .. seq .. '"}')`;

/** Exponential backoff from 500 ms to 30 s, with jitter so processes don't reconnect in step. */
export function reconnectDelay(failures: number): number {
  const ceiling = Math.min(30_000, 500 * 2 ** failures);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

/** How long a call waits for Redis to connect before going on without it. */
export const REDIS_WAIT_MS = 1000;

/** One Redis connection that reconnects by itself and reports each fresh connection. */
export function connection(
  /** A promise when the address is known only once the app runs. */
  address: string | undefined | Promise<string>,
  connected: (redis: RedisClient) => void,
) {
  let url = address;
  let wanted = false;
  let redis: RedisClient | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let failures = 0;
  let failure: unknown;
  const waiters: (() => void)[] = [];
  const lost = (client: RedisClient, delay?: number) => {
    if (redis !== client) return;
    redis = undefined;
    if (closed || timer) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        start();
      },
      delay ?? reconnectDelay(failures++),
    );
    timer.unref();
  };
  const start = () => {
    if (closed || redis || timer) return;
    if (typeof url === "object") {
      wanted = true;
      return;
    }
    // Bun's own reconnect keeps no subscriptions we can see; a fresh client resubscribes explicitly.
    const client = new Bun.RedisClient(url, {
      autoReconnect: false,
      enableOfflineQueue: false,
    });
    redis = client;
    client.onclose = () => lost(client);
    client.connect().then(
      () => {
        if (redis !== client) return;
        failures = 0;
        failure = undefined;
        connected(client);
        for (const wake of waiters.splice(0)) wake();
      },
      (error) => {
        failure = error;
        lost(client);
      },
    );
  };
  if (typeof address === "object")
    void address.then((text) => {
      url = text;
      if (wanted) start();
    });
  return {
    get(): RedisClient | undefined {
      start();
      return redis?.connected ? redis : undefined;
    },
    failure: () => failure,
    /** Resolves after the next connection is made and announced, or after `ms`. */
    opened(ms: number): Promise<void> {
      if (redis?.connected) return Promise.resolve();
      start();
      return new Promise((resolve) => {
        const wake = () => {
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(() => {
          const at = waiters.indexOf(wake);
          if (at >= 0) waiters.splice(at, 1);
          resolve();
        }, ms);
        waiters.push(wake);
      });
    },
    /** Drops `client` and dials a fresh one after `delay`, as if it had closed. */
    reset(client: RedisClient, delay: number) {
      lost(client, delay);
      client.close();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      for (const wake of waiters.splice(0)) wake();
      const client = redis;
      redis = undefined;
      client?.close();
    },
  };
}

/**
 * Fans socket emits and kicks out across processes through Redis pub/sub, one
 * channel per room topic. An emit is a PUBLISH only: every process, the emitting
 * one included, delivers it once to its own connections. With `replay` it is kept
 * in a stream too, and a process whose connection dropped delivers what it missed
 * from there. Uses Bun's built-in Redis client and two connections, one to
 * publish and one to subscribe.
 */
export function redisBroker(options: RedisBrokerOptions = {}): SocketBroker {
  const limit = options.queue ?? 1000;
  if (!Number.isInteger(limit) || limit < 0)
    throw new Error("redisBroker queue must be a nonnegative integer");
  const channel = (topic: string) => `brick:socket:${topic}`;
  const rooms = new Map<string, Room>();
  const pending = new Map<string, Promise<unknown>>();
  const stream = (topic: string) => `brick:socket:stream:${topic}`;
  // Failures stay non-fatal (an emit is best effort) but leave a trace, once per kind.
  const warned = new Set<string>();
  const warn = (what: string) => (error: unknown) => {
    if (warned.has(what)) return;
    warned.add(what);
    console.warn(
      `[Brick-TS] Redis socket broker: ${what} failed; later failures of it are not logged.`,
      error,
    );
  };
  const queue: ((redis: RedisClient) => void)[] = [];
  const send = (work: (redis: RedisClient) => void) => {
    const redis = publisher.get();
    if (redis) return work(redis);
    queue.push(work);
    if (queue.length > limit) queue.shift();
  };
  const deliver = (room: Room, message: SocketDelivered) => {
    if (
      message.type !== "kick" &&
      message.seq !== undefined &&
      (room.last === undefined || compareSocketSeq(message.seq, room.last) > 0)
    )
      room.last = message.seq;
    for (const listener of room.listeners) listener(message);
  };
  const receive = (payload: string, name: string) => {
    let message: SocketBrokerMessage;
    try {
      message = JSON.parse(payload);
    } catch {
      return;
    }
    const room = rooms.get(name);
    if (room?.waiting) room.waiting.push(message);
    else if (room) deliver(room, message);
  };
  /** After a SUBSCRIBE: notes where a replay room is, or, when it was subscribed before, delivers what was emitted while it was not. */
  const catchUp = async (room: Room, replay: SocketReplay) => {
    const { waiting } = room;
    if (!waiting) {
      const at = await head();
      room.last ??= at;
      return;
    }
    const missed = await history(room.topic, room.last!, replay);
    const restart = missed ? undefined : await head();
    // The connection dropped again meanwhile: the next SUBSCRIBE catches up.
    if (room.waiting !== waiting) return;
    room.waiting = undefined;
    if (restart !== undefined)
      deliver(room, { type: "gap", topic: room.topic, seq: restart });
    for (const message of missed ?? []) deliver(room, message);
    const { last } = room;
    for (const message of waiting)
      if (
        message.type === "kick" ||
        message.seq === undefined ||
        compareSocketSeq(message.seq, last!) > 0
      )
        deliver(room, message);
  };
  let subscribeFailures = 0;
  const subscribe = (redis: RedisClient, name: string, room: Room) => {
    // It was subscribed before: hold what arrives until what it missed is delivered.
    if (room.replay && room.last !== undefined)
      room.waiting = [...(room.waiting ?? [])];
    const done = redis
      .subscribe(name, receive)
      .then(() => {
        subscribeFailures = 0;
        if (room.replay) void catchUp(room, room.replay);
      })
      .catch((error) => {
        warn("SUBSCRIBE")(error);
        // The connection stays up, so nothing else would subscribe the channel again; a fresh one does.
        subscriber.reset(redis, reconnectDelay(subscribeFailures++));
      });
    pending.set(name, done);
    void done.then(() => {
      if (pending.get(name) === done) pending.delete(name);
    });
  };
  const { url } = options;
  const known = Promise.withResolvers<string>();
  const address =
    url === undefined || typeof url === "string" ? url : known.promise;
  const publisher = connection(address, (redis) => {
    for (const work of queue.splice(0)) work(redis);
  });
  const subscriber = connection(address, (redis) => {
    for (const [name, room] of rooms) subscribe(redis, name, room);
  });
  /** Where a room is when this is called: what is emitted while it waits for Redis is after it. */
  const head = async (): Promise<string> => {
    const called = Date.now();
    try {
      await publisher.opened(REDIS_WAIT_MS);
      const waited = Date.now() - called;
      const [seconds, micros] = (await publisher.get()!.send("TIME", [])) as [
        string,
        string,
      ];
      return `${Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) - waited - 1}-0`;
    } catch {
      return `${called - 1}-0`;
    }
  };
  const history = async (
    topic: string,
    since: string,
    replay: SocketReplay,
  ): Promise<SocketBrokerMessage[] | undefined> => {
    let raw: [string, string[]][];
    try {
      await publisher.opened(REDIS_WAIT_MS);
      raw = await publisher.get()!.send("XRANGE", [stream(topic), "-", "+"]);
    } catch {
      return undefined;
    }
    const ms = (seq: string) => Number(seq.split("-")[0]);
    const after = raw.filter(([id]) => compareSocketSeq(id, since) > 0);
    // Nothing kept at or before `since`: entries after it may have been trimmed or expired.
    if (
      after.length === raw.length &&
      (raw.length >= replay.keep ||
        (raw[0] ? ms(raw[0][0]) : Date.now()) - ms(since) >= replay.maxAgeMs)
    )
      return undefined;
    return after.map(([seq, fields]) => ({
      type: "emit" as const,
      topic,
      frame: fields[fields.indexOf("m") + 1]!,
      seq,
    }));
  };
  const broker: SocketBroker = {
    publish(message, replay) {
      const name = channel(message.topic);
      if (message.type !== "emit" || !replay)
        return send(
          (redis) =>
            void redis
              .publish(name, JSON.stringify(message))
              .catch(warn("PUBLISH")),
        );
      send(
        (redis) =>
          void redis
            .send("EVAL", [
              KEEP_AND_PUBLISH,
              "1",
              stream(message.topic),
              String(replay.keep),
              message.frame,
              String(replay.maxAgeMs),
              name,
              JSON.stringify(message),
            ])
            .catch(warn("EVAL")),
      );
    },
    head,
    history,
    subscribe(topic, listener, replay) {
      const name = channel(topic);
      let room = rooms.get(name);
      if (!room) {
        room = { topic, replay, listeners: new Set() };
        rooms.set(name, room);
        const redis = subscriber.get();
        if (redis) subscribe(redis, name, room);
      }
      const held = room;
      held.listeners.add(listener);
      return () => {
        held.listeners.delete(listener);
        if (held.listeners.size || rooms.get(name) !== held) return;
        rooms.delete(name);
        pending.delete(name);
        void subscriber.get()?.unsubscribe(name).catch(warn("UNSUBSCRIBE"));
      };
    },
    async ready(topic) {
      const name = channel(topic);
      // Wait briefly for Redis, so a join is acknowledged once its emits can arrive.
      if (!pending.has(name)) await subscriber.opened(REDIS_WAIT_MS);
      await pending.get(name);
    },
    close() {
      publisher.close();
      subscriber.close();
    },
  };
  if (typeof address === "object")
    settle.set(
      holdConfigs(broker, [url]),
      Effect.map(readSetting(url!), known.resolve),
    );
  return broker;
}
