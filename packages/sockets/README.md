# @brickkit/sockets

WebSockets for a [Brick](https://www.brickkit.dev) app: typed sockets with rooms and replay, and raw sockets for a third party's client.

```sh
bun add @brickkit/sockets
```

```ts
import * as Brick from "@brickkit/core";
import { socket } from "@brickkit/sockets";
import { Effect, Schema } from "effect";

export const chat = Brick.Service("chat");

export const live = socket(chat, {
  name: "live",
  input: { say: Schema.String },
  output: { said: Schema.String },
  join: () => Effect.succeed(true),
  handlers: { say: ({ input, socket }) => socket.emit("lobby", "said", input) },
});
```

It is served at `/api/chat/live` by `app.listen` of `Brick.App({ services: [chat] })`. To reach the clients of other processes, give the app a broker: `sockets: { broker: redisBroker(), secret }`. The browser client is `@brickkit/core/client`.
