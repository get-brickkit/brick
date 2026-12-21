import { Effect } from "effect";
import {
  holdConfigs,
  readSetting,
  type ConfigProblem,
  type Setting,
} from "./config";
import { splitSeq } from "./socket-protocol";
import type { SocketBroker, SocketBrokerMessage } from "./socket-types";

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
 * one included, delivers it once to its own connections. Uses Bun's built-in
 * Redis client and two connections, one to publish and one to subscribe.
 */
export function redisBroker(options: RedisBrokerOptions = {}): SocketBroker {
  const limit = options.queue ?? 1000;
  if (!Number.isInteger(limit) || limit < 0)
    throw new Error("redisBroker queue must be a nonnegative integer");
  const channel = (topic: string) => `brick:socket:${topic}`;
  const listeners = new Map<
    string,
    Set<(message: SocketBrokerMessage) => void>
  >();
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
  const receive = (payload: string, name: string) => {
    let message: SocketBrokerMessage;
    try {
      message = JSON.parse(payload);
    } catch {
      return;
    }
    for (const deliver of listeners.get(name) ?? []) deliver(message);
  };
  let subscribeFailures = 0;
  const subscribe = (redis: RedisClient, name: string) => {
    const done = redis
      .subscribe(name, receive)
      .then(() => void (subscribeFailures = 0))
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
    for (const name of listeners.keys()) subscribe(redis, name);
  });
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
      const key = stream(message.topic);
      send((redis) => {
        // Replies come back in order, so each PUBLISH follows its XADD in emit order.
        void redis
          .send("XADD", [
            key,
            "MAXLEN",
            "~",
            String(replay.keep),
            "*",
            "m",
            message.frame,
          ])
          .then((seq: string) => {
            void redis
              .send("PEXPIRE", [key, String(replay.maxAgeMs)])
              .catch(warn("PEXPIRE"));
            return redis.publish(name, JSON.stringify({ ...message, seq }));
          })
          .catch(warn("XADD/PUBLISH"));
      });
    },
    async head() {
      try {
        await publisher.opened(REDIS_WAIT_MS);
        const [seconds, micros] = (await publisher.get()!.send("TIME", [])) as [
          string,
          string,
        ];
        return `${Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) - 1}-0`;
      } catch {
        return `${Date.now() - 1}-0`;
      }
    },
    async history(topic, since, replay) {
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
    },
    subscribe(topic, deliver) {
      const name = channel(topic);
      let local = listeners.get(name);
      if (!local) {
        local = new Set();
        listeners.set(name, local);
        const redis = subscriber.get();
        if (redis) subscribe(redis, name);
      }
      local.add(deliver);
      return () => {
        local.delete(deliver);
        if (local.size || listeners.get(name) !== local) return;
        listeners.delete(name);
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
