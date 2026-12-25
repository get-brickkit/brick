import { localBroker, type App, type SocketBroker } from "@brickkit/core";
import {
  socketsOf,
  type HostSocket,
  type HostSocketServer,
} from "@brickkit/core/host";
import { Effect, type Context, type Scope } from "effect";
import { HttpBody, HttpServerRequest, HttpServerResponse } from "effect/http";
import { declareObject } from "./object";

/** What workerd has beside the standard `WebSocket`. */
declare const WebSocketPair: new () => {
  0: WebSocket;
  1: WebSocket & { accept(): void };
};

/** On the object's answer for a refused connection: how the Worker is to close it. Only the Worker sees it. */
const REFUSED = "x-brick-refused";

/** Hands workerd's own `101` answer, which carries the socket, through Effect's. */
const switching = (response: Response) =>
  HttpServerResponse.setBody(
    HttpServerResponse.empty({ status: 101 }),
    HttpBody.raw(response),
  );

/**
 * The object's answer to an upgrade, for the client. A refused connection is
 * accepted and closed here in the Worker: in the object, a client that does not
 * finish the close would keep it running, and billed.
 */
export function closeRefused(
  answer: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
  const refused = answer.headers[REFUSED];
  if (refused === undefined) return answer;
  const { code, reason } = JSON.parse(decodeURIComponent(refused));
  const { 0: client, 1: wire } = new WebSocketPair();
  wire.accept();
  wire.close(code, reason);
  return switching(
    new Response(null, {
      status: 101,
      webSocket: client,
      headers: {
        "sec-websocket-protocol": answer.headers["sec-websocket-protocol"]!,
      },
    } as ResponseInit),
  );
}

type Publish = Parameters<SocketBroker["publish"]>;

/** Serves an app's sockets with `WebSocketPair`, as `Bun.serve` does with its own. */
export function socketServer(
  sockets: NonNullable<ReturnType<typeof socketsOf>>,
) {
  const topics = new Map<string, Set<HostSocket>>();
  const accepted = new WeakMap<Request, Response>();
  const server: HostSocketServer = {
    publish: (topic, frame) => {
      for (const socket of topics.get(topic) ?? []) socket.send(frame);
    },
    upgrade: (request, { data, headers, refusal }) => {
      if (refusal) {
        const answer = new Response(null, {
          status: 403,
          ...(headers && { headers }),
        });
        // Encoded: a reason may hold characters that a header may not.
        answer.headers.set(
          REFUSED,
          encodeURIComponent(JSON.stringify(refusal)),
        );
        accepted.set(request, answer);
        return true;
      }
      const { 0: client, 1: wire } = new WebSocketPair();
      const mine = new Set<string>();
      const leave = (topic: string) => {
        mine.delete(topic);
        const members = topics.get(topic);
        if (members?.delete(socket) && !members.size) topics.delete(topic);
      };
      const socket: HostSocket = {
        data,
        get readyState() {
          return wire.readyState;
        },
        send: (frame) => {
          // A connection that broke before its close event came.
          try {
            wire.send(frame as string);
            return 1;
          } catch {
            return 0;
          }
        },
        close: (code, reason) => {
          try {
            wire.close(code, reason);
          } catch {}
        },
        subscribe: (topic) => {
          mine.add(topic);
          topics.set(topic, (topics.get(topic) ?? new Set()).add(socket));
        },
        unsubscribe: leave,
        isSubscribed: (topic) => mine.has(topic),
      };
      let closed = false;
      const end = (code: number, reason: string) => {
        if (closed) return;
        closed = true;
        for (const topic of mine) leave(topic);
        sockets.close(socket, code, reason);
        socket.close();
      };
      wire.accept();
      wire.addEventListener("message", ({ data }) =>
        sockets.message(
          socket,
          typeof data === "string" ? data : Buffer.from(data as ArrayBuffer),
        ),
      );
      wire.addEventListener("close", ({ code, reason }) => end(code, reason));
      wire.addEventListener("error", () => end(1006, ""));
      accepted.set(
        request,
        new Response(null, {
          status: 101,
          webSocket: client,
          ...(headers && { headers }),
        } as ResponseInit),
      );
      void sockets.open(socket);
      return true;
    },
  };
  return {
    fetch: async (request: Request): Promise<Response> =>
      sockets.matches(request)
        ? ((await sockets.upgrade(request, server)) ?? accepted.get(request)!)
        : new Response("Not found", { status: 404 }),
  };
}

/**
 * The Durable Object that holds the app's connections. It runs the app as well,
 * for the handlers of the sockets: `start` builds it with the broker it is given.
 */
export const SocketsObject = (
  id: string,
  start: (broker: SocketBroker) => Effect.Effect<App, never, Scope.Scope>,
) =>
  declareObject(
    `${id}Sockets`,
    Effect.succeed(
      Effect.gen(function* () {
        const broker = localBroker();
        const server = socketServer(socketsOf(yield* start(broker))!);
        return {
          fetch: Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const web = yield* HttpServerRequest.toWeb(request);
            const response = yield* Effect.promise(() => server.fetch(web));
            return response.status === 101
              ? switching(response)
              : HttpServerResponse.fromWeb(response);
          }).pipe(Effect.orDie),
          publish: (...[message, replay]: Publish) =>
            Effect.sync(() => void broker.publish(message, replay)),
        };
      }),
    ),
  );

/** The connections of an app are all in one object, by this name. */
export const CONNECTIONS = "connections";

/** The broker of the app in the Worker: an emit goes to the object that holds the connections. */
export function remoteBroker(
  publish: (...message: Publish) => Effect.Effect<void, unknown, any>,
  context: Context.Context<never>,
): SocketBroker {
  // No connection is ever opened on this side, so nothing reads a room here.
  const elsewhere = (): never => {
    throw new Error("Brick: the connections are in the Durable Object");
  };
  return {
    publish: (message, replay) =>
      Effect.runPromise(
        publish(message, replay).pipe(
          // As with any broker, an emit that is lost does not fail the call that made it.
          Effect.catchCause((cause) =>
            Effect.logError("[Brick] A socket emit was not delivered", cause),
          ),
          Effect.provideContext(context),
        ) as Effect.Effect<void>,
      ),
    head: elsewhere,
    history: elsewhere,
    subscribe: () => () => {},
  };
}
