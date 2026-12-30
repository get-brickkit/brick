# Sockets

Sockets are a package of their own: `bun add @brickkit/core @brickkit/sockets`, with the same version for every `@brickkit` package. `socket(service, { ... })`, `rawSocket(service, { ... })`, `localBroker`, `redisBroker` and `SocketDenied` come from it. The browser client stays in `@brickkit/core/client`, so a front end needs no new package.

Docs: `https://www.brickkit.dev/docs/websockets.md`, `/docs/client/sockets.md`, `/docs/raw-sockets.md`, `/docs/guides/build-a-chat-room.md`

```ts title="src/chat.ts"
import * as Brick from "@brickkit/core";
import { socket } from "@brickkit/sockets";
import { Context, Effect, Schema } from "effect";

class Actor extends Context.Service<Actor, { id: string }>()("app/Actor") {}
declare const userOfToken: (
  token: string | undefined,
) => Effect.Effect<{ id: string } | undefined>;

const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: function* ({ request }) {
    // A socket's `token` arrives here too, as `authorization: Bearer <token>`.
    const header = request.headers.get("authorization");
    const user = yield* userOfToken(header?.replace("Bearer ", ""));
    if (!user) return yield* new Brick.Unauthorized({ message: "Sign in" });
    return user;
  },
});
const chat = Brick.Service("chat", { middleware: [Authenticated] });

const Message = Schema.Struct({ from: Schema.String, text: Schema.String });

// GET /api/chat/live
export const live = socket(chat, {
  name: "live",
  input: { say: Schema.Struct({ room: Schema.String, text: Schema.String }) },
  output: { message: Message },
  join: ({ room }) => Effect.succeed(room.startsWith("room:")),
  handlers: {
    say: function* ({ input, socket }) {
      if (!socket.rooms.has(input.room))
        return yield* new Brick.Forbidden({ message: "Join the room first" });
      const from = (yield* Actor).id;
      yield* socket.emit(input.room, "message", { from, text: input.text });
    },
  },
});

export default Brick.App({ services: [chat] });
```

## A browser authenticates with `token`

`brick gen client` writes the contract that the client imports:

```ts title="_brick/contract.ts"
import type { BrickClientSocket } from "@brickkit/core/client";

export type AppContract = {
  chat: {
    live: BrickClientSocket<
      { say: { room: string; text: string } },
      { message: { from: string; text: string } },
      {}
    >;
  };
};
export declare const contract: AppContract;
```

```ts title="web/src/live.ts"
import { BrickSocketError, createBrickClient } from "@brickkit/core/client";
import { contract } from "../../_brick/contract";

declare function getSessionToken(): Promise<string>;
declare function showSignIn(): void;

const api = createBrickClient({ baseUrl: "http://localhost:4000", contract });
const live = api.chat.live.connect({ token: () => getSessionToken() });
live.on("message", ({ from, text }) => console.log(from, text));

try {
  await live.ready;
  await live.join("room:lobby");
  live.send("say", { room: "room:lobby", text: "hello" });
} catch (error) {
  if (error instanceof BrickSocketError && error.code === "UNAUTHORIZED")
    showSignIn();
  else throw error;
}
```

- Pass `connect({ token: () => ... })`. The middleware reads it as `authorization: Bearer <token>`.
- `token` is a function. It runs before each connect, so return a fresh token and not a cached one.
- The `headers` of `createBrickClient` do not reach sockets.
- A refused connection rejects `live.ready` with a `BrickSocketError`. Its `code` is the error's, such as `UNAUTHORIZED`. The client then stops: call `connect()` again after sign-in.
- A session cookie works without a `token` when the page and the app share an origin.

## On the server

- `socket(service, { name, input, output, handlers, guard, rooms, join, leave })` takes a map of Schemas for the client's events (`input`) and the server's (`output`).
- The service's middleware runs at the upgrade and before every message. `guard`, `rooms`, `join` and handlers can `yield* Actor`.
- `brick lint` (`socket-guard`) wants `join`, and `guard` unless the service has middleware. A `public: true` socket skips the middleware, so it needs its own `guard`.
- Handlers return Effects. `socket.send(event, payload)` answers this connection.
- `yield* live.emit(rooms, event, payload)` broadcasts from an action, a listener or a schedule.
- Inside the socket's own handlers, use `socket.emit` and `socket.kick`. `live` has no type inside its own declaration (TS7022).
- `emit(..., { after: tx })` sends only when the transaction commits.

## Rooms and presence

- `rooms` returns the rooms that a connection starts in. `join({ ctx, room, socket })` decides on each room that a client asks for.
- `socket.id` stays the same for the connection. `socket.rooms` holds its current rooms, in handlers, `open`, `join`, `leave` and `close`.
- `leave({ ctx, room, socket })` runs after a client leaves a room or a `kick` removes it. A kick's `leave` waits behind the connection's messages.
- `leave` does not run when the connection closes. Read `socket.rooms` in `close` instead.
- One exception: if the connection closes while `join` runs and `join` then returns true, Brick calls `leave` for that room.
- These are enough for presence. `/docs/websockets.md` has the example.

## Origins, servers and processes

- An upgrade must come from the app's own origin or one in `allowedOrigins`.
- An upgrade without an `Origin` header, as a server sends, is accepted. `allowMissingOrigin: false` refuses it.
- Sockets work under `app.listen`, `brick dev` and `brick start`, not through `app.fetch`. Test one with `app.listen(0)`.
- A client without Brick's subprotocols, such as a plain `new WebSocket(url)`, gets no reason when it is refused: HTTP 403, and close code 1006 in a browser. Use the typed client, or check the credentials first.
- For several processes, set `Brick.App({ sockets: { broker: redisBroker() } })`, with `redisBroker` of `@brickkit/sockets`. It needs Bun.
- `rawSocket(service, { name, message })` serves a client whose frames you do not control, such as a telephony stream. It takes `public: true` too.
