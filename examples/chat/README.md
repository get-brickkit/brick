# Chat example

A small realtime chat backend on `@brickkit/core` and `@brickkit/sockets`. A client creates a room, joins it over a WebSocket, and receives every message posted to it. History pages back with a cursor, and a schedule deletes old messages.

| Part                                                                                     | What it shows                                                                                                                           | Docs                                                                                                     |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`chatter` middleware](src/services/chat/chatter.ts)                                     | reads the nickname from `Authorization: Bearer`, provides it as the `Chatter` service, and gives it an identity                         | [Authentication](https://www.brickkit.dev/docs/authentication)                                           |
| [`room` resource](src/services/chat/resources/room/room.resource.ts)                     | `crud()` with `create`, `list`, `get`, field schemas and a `guard`                                                                      | [Resources and CRUD](https://www.brickkit.dev/docs/resources-and-crud)                                   |
| [`postMessage` action](src/services/chat/actions/post-message.action.ts)                 | a validated body, a typed `RoomNotFound` error, a `rateLimit` per chatter, and a write plus `emitEvent` in one transaction              | [Errors](https://www.brickkit.dev/docs/errors), [Rate limits](https://www.brickkit.dev/docs/rate-limits) |
| [`broadcastMessage` listener](src/services/chat/listeners/broadcast-message.listener.ts) | runs after the commit and emits the event to the room                                                                                   | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                               |
| [`live` socket](src/services/chat/sockets/live.socket.ts)                                | `join` that checks the room, a `typing` event that only a member of the room may send, and `emit` to a room                             | [WebSockets](https://www.brickkit.dev/docs/websockets)                                                   |
| [`history` action](src/services/chat/actions/history.action.ts)                          | keyset pagination: newest first, `before` is the last id you saw                                                                        | [Paginate results](https://www.brickkit.dev/docs/guides/paginate-results)                                |
| [`pruneMessages` schedule](src/services/chat/schedules/prune-messages.schedule.ts)       | an hourly delete, 1000 rows at a time, of messages past `CHAT_RETENTION_DAYS` (30 by default), with `schedule` of `@brickkit/schedules` | [Schedules](https://www.brickkit.dev/docs/schedules)                                                     |
| [tests](test/chat.test.ts)                                                               | the typed client over `TestApp`, a real socket on `app.listen(0)`, and `TestClock` for the retention window                             | [Testing](https://www.brickkit.dev/docs/testing)                                                         |
| [`scripts/client.ts`](scripts/client.ts)                                                 | the typed client from `@brickkit/core/client`, with the contract that `brick gen` writes                                                | [Client](https://www.brickkit.dev/docs/client)                                                           |

The files follow the [`layout` lint preset](https://www.brickkit.dev/docs/project-structure), and `brick lint` reports no problems.

## Run

```sh
bun install
bun run dev
```

The server listens on port 4100 and stores its data in `.data/chat.sqlite`. Set `CHAT_DATABASE` to use another file and `CHAT_RETENTION_DAYS` to keep messages for another number of days.

The app applies the SQL files in [`drizzle/chat`](drizzle/chat) at startup, with `migrateDatabase`. After you change a table, run `bunx brick db generate`, review the SQL and commit it. The tests create their tables with `syncSchema` instead. See [Migrations](https://www.brickkit.dev/docs/migrations).

## Try it

A nickname is a bearer token of 1 to 32 letters, digits, `_` or `-`, the characters a socket can carry. It identifies a caller for this example, and proves nothing: replace the middleware with your session lookup.

```sh
curl -s localhost:4100/api/chat/room -H 'authorization: Bearer ada' \
  -H 'content-type: application/json' -d '{"name":"lobby"}'
```

```json
{
  "id": "373f8f25-8c94-4323-9212-3d8f1b73675d",
  "name": "lobby",
  "createdAt": "2026-12-07T21:21:25.119Z"
}
```

Open a second terminal and run the typed client. It creates its own room, joins it, posts a message, and prints what the socket pushed:

```sh
bun run client ada
```

```text
pushed over the socket: ada: hello from the client
history holds 1 message
```

Post to the room above. Replace `<id>` with the `id` from the first response:

```sh
curl -s localhost:4100/api/chat/post-message -H 'authorization: Bearer ada' \
  -H 'content-type: application/json' -d '{"roomId":"<id>","text":"hello"}'
```

Read it back two at a time. `nextBefore` is the cursor for the next page, and it is `null` on the last one:

```sh
curl -s 'localhost:4100/api/chat/history?roomId=<id>&limit=2' -H 'authorization: Bearer ada'
curl -s 'localhost:4100/api/chat/history?roomId=<id>&limit=2&before=3' -H 'authorization: Bearer ada'
```

```json
{
  "items": [
    {
      "id": 4,
      "roomId": "<id>",
      "author": "ada",
      "text": "three",
      "postedAt": 1796678491729
    },
    {
      "id": 3,
      "roomId": "<id>",
      "author": "ada",
      "text": "two",
      "postedAt": 1796678491705
    }
  ],
  "nextBefore": 3
}
```

A chatter may post 20 messages in 10 seconds. The next call answers `RATE_LIMITED` (429) with a `Retry-After` header. The count is in memory, so use `redis()` when more than one process serves the app.

An unknown room answers a typed error:

```sh
curl -s localhost:4100/api/chat/post-message -H 'authorization: Bearer ada' \
  -H 'content-type: application/json' -d '{"roomId":"3f1f9a52-6c0e-4b0a-9b7e-2d1d6a0c9a11","text":"hi"}'
```

```json
{
  "name": "ActionExecutionError",
  "code": "ROOM_NOT_FOUND",
  "message": "No such room",
  "status": 404,
  "details": { "roomId": "3f1f9a52-6c0e-4b0a-9b7e-2d1d6a0c9a11" }
}
```

## Test and check

```sh
bun run test
bun run typecheck
bun run lint
```

`test` and `typecheck` run `brick gen` first. It rewrites `_brick/services.gen.ts`, which the app imports and the repository keeps, and `_brick/contract.ts`, which the tests and `scripts/client.ts` import and git ignores.

## Limits of this example

- Broadcast is at most once and the listener delivers at least once. A client that reconnects misses what was sent while it was offline, so it reads `history` to catch up, and it ignores a message id it has already shown.
- One process: a second process needs `sockets: { broker: redisBroker() }`, with `redisBroker` of `@brickkit/sockets`.
