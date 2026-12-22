import { describe, expect, it } from "bun:test";
import {
  ActionExecutionError,
  BrickSocketError,
  createBrickClient,
  ValidationError,
} from "@brickkit/core/client";
import * as Brick from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { type Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { contract } from "../_brick/contract";
import { options } from "../src/options";
import { database } from "../src/services/chat/chat.service";
import { roomChannel } from "../src/services/chat/sockets/live.socket";
import { messages } from "../src/services/chat/tables/messages.table";

const testApp = () =>
  TestApp.layer({
    ...options,
    storage: Brick.Storage({ driver: Brick.memory() }),
    layer: Layer.effectDiscard(Brick.syncSchema(database)).pipe(
      Layer.provide(database.layer),
    ),
    events: { dispatch: { timer: false } },
  });

const unknownRoom = () => crypto.randomUUID();

type Running = Effect.Success<typeof TestApp>;

type ChatDatabase = Context.Service.Identifier<typeof database.Database>;

const inChat = <A, E>(
  test: (running: Running) => Effect.Effect<A, E, ChatDatabase>,
) =>
  Effect.runPromise(
    Effect.flatMap(TestApp, test).pipe(Effect.provide(testApp())),
  );

const clientFor = ({ fetch }: Running, nickname: string) =>
  createBrickClient({
    baseUrl: "http://chat.test",
    contract,
    fetch,
    headers: { authorization: `Bearer ${nickname}` },
  });

const connect = (running: Running, nickname: string, server: URL) =>
  createBrickClient({
    baseUrl: server.origin,
    contract,
    fetch: running.fetch,
  }).chat.live.connect({ token: () => nickname, reconnect: false });

const deliver = (running: Running) =>
  Effect.flatMap(Effect.fromNullishOr(running.app.events), (events) =>
    Effect.promise(() => events.drain()),
  );

const runSchedules = (running: Running) =>
  Effect.flatMap(
    Effect.fromNullishOr(running.app.events?.schedules),
    (schedules) => Effect.promise(() => schedules.drain()),
  );

const postAs = (running: Running, roomId: string, text: string) =>
  clientFor(running, "alice").chat.postMessage({ roomId, text });

const post = (running: Running, roomId: string, text: string) =>
  Effect.promise(() => postAs(running, roomId, text));

const createRoom = (running: Running, name: string) =>
  Effect.promise(() => clientFor(running, "alice").chat.room.create({ name }));

describe("rooms", () => {
  it("refuses a call that carries no nickname", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          running.fetch("/api/chat/room/query", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
        );
        expect(response.status).toBe(401);
      }),
    ));

  it("refuses a nickname the socket could not carry", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const error = yield* Effect.promise(() =>
          clientFor(running, "Ada Lovelace")
            .chat.room.list({})
            .catch((cause: unknown) => cause),
        );
        expect(error).toMatchObject({ code: "UNAUTHORIZED", status: 401 });
      }),
    ));

  it("refuses a reserved nickname", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const error = yield* Effect.promise(() =>
          clientFor(running, "Admin")
            .chat.room.create({ name: "lobby" })
            .catch((cause: unknown) => cause),
        );
        expect(error).toBeInstanceOf(ActionExecutionError);
        expect(error).toMatchObject({ code: "FORBIDDEN", status: 403 });
      }),
    ));

  it("creates a room and lists it", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        const { items } = yield* Effect.promise(() =>
          clientFor(running, "bob").chat.room.list({}),
        );
        expect(items).toEqual([lobby]);
        expect(lobby.name).toBe("lobby");
      }),
    ));
});

describe("postMessage", () => {
  it("stores the message under the caller's nickname", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        const posted = yield* post(running, lobby.id, "hello");
        expect(posted).toMatchObject({
          roomId: lobby.id,
          author: "alice",
          text: "hello",
        });
        const { items } = yield* Effect.promise(() =>
          clientFor(running, "bob").chat.history({ roomId: lobby.id }),
        );
        expect(items).toEqual([posted]);
      }),
    ));

  it("answers a typed error for an unknown room", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const roomId = unknownRoom();
        const error = yield* Effect.promise(() =>
          postAs(running, roomId, "hello").catch((cause: unknown) => cause),
        );
        expect(error).toBeInstanceOf(ActionExecutionError);
        expect(error).toMatchObject({
          code: "ROOM_NOT_FOUND",
          status: 404,
          details: { roomId },
        });
      }),
    ));

  it("rejects a room id that is not a UUID", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const error = yield* Effect.promise(() =>
          postAs(running, "", "hello").catch((cause: unknown) => cause),
        );
        expect(error).toBeInstanceOf(ValidationError);
      }),
    ));

  it("refuses the twenty-first message in ten seconds, and lets the next window through", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        for (let sent = 0; sent < 20; sent++)
          yield* post(running, lobby.id, `message ${sent}`);

        const error = yield* Effect.promise(() =>
          postAs(running, lobby.id, "one too many").catch(
            (cause: unknown) => cause,
          ),
        );
        expect(error).toMatchObject({ code: "RATE_LIMITED", status: 429 });

        const other = yield* Effect.promise(() =>
          clientFor(running, "bob").chat.postMessage({
            roomId: lobby.id,
            text: "bob has his own count",
          }),
        );
        expect(other.author).toBe("bob");

        yield* TestClock.adjust("10 seconds");
        const next = yield* post(running, lobby.id, "a new window");
        expect(next.text).toBe("a new window");
      }),
    ));

  it("rejects an empty text and a text over the limit", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        for (const text of ["", "x".repeat(501)]) {
          const error = yield* Effect.promise(() =>
            postAs(running, lobby.id, text).catch((cause: unknown) => cause),
          );
          expect(error).toBeInstanceOf(ValidationError);
        }
      }),
    ));
});

describe("history", () => {
  it("pages from the newest message back with a cursor", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        for (const text of ["one", "two", "three", "four", "five"])
          yield* post(running, lobby.id, text);
        const bob = clientFor(running, "bob");
        const texts = (page: { items: readonly { text: string }[] }) =>
          page.items.map((message) => message.text);

        const first = yield* Effect.promise(() =>
          bob.chat.history({ roomId: lobby.id, limit: "2" }),
        );
        expect(texts(first)).toEqual(["five", "four"]);
        expect(first.nextBefore).toBe(first.items[1].id);

        const second = yield* Effect.promise(() =>
          bob.chat.history({
            roomId: lobby.id,
            limit: "2",
            before: String(first.nextBefore),
          }),
        );
        expect(texts(second)).toEqual(["three", "two"]);

        const last = yield* Effect.promise(() =>
          bob.chat.history({
            roomId: lobby.id,
            limit: "2",
            before: String(second.nextBefore),
          }),
        );
        expect(texts(last)).toEqual(["one"]);
        expect(last.nextBefore).toBeNull();
      }),
    ));

  it("answers a typed error for an unknown room", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const error = yield* Effect.promise(() =>
          clientFor(running, "bob")
            .chat.history({ roomId: unknownRoom() })
            .catch((cause: unknown) => cause),
        );
        expect(error).toMatchObject({ code: "ROOM_NOT_FOUND", status: 404 });
      }),
    ));
});

describe("live socket", () => {
  it("sends a posted message to the clients in that room only", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const server = running.app.listen(0).url;
        const red = yield* createRoom(running, "red");
        const blue = yield* createRoom(running, "blue");
        const bob = connect(running, "bob", server);
        const carol = connect(running, "carol", server);
        const seen = { bob: [] as string[], carol: [] as string[] };
        bob.on("message", (message) => seen.bob.push(message.text));
        carol.on("message", (message) => seen.carol.push(message.text));
        const bobFlushed = new Promise((resolve) => bob.on("typing", resolve));
        const carolFlushed = new Promise((resolve) =>
          carol.on("typing", resolve),
        );

        yield* Effect.promise(async () => {
          await Promise.all([bob.ready, carol.ready]);
          await bob.join(roomChannel(red.id));
          await carol.join(roomChannel(blue.id));
        });
        yield* post(running, red.id, "to red");
        yield* post(running, blue.id, "to blue");
        yield* deliver(running);
        bob.send("typing", { roomId: red.id });
        carol.send("typing", { roomId: blue.id });
        yield* Effect.promise(() => Promise.all([bobFlushed, carolFlushed]));

        expect(seen).toEqual({ bob: ["to red"], carol: ["to blue"] });
        bob.close();
        carol.close();
      }),
    ));

  it("tells the room who is typing", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const server = running.app.listen(0).url;
        const lobby = yield* createRoom(running, "lobby");
        const alice = connect(running, "alice", server);
        const bob = connect(running, "bob", server);
        const typing = new Promise((resolve) => bob.on("typing", resolve));

        yield* Effect.promise(async () => {
          await Promise.all([alice.ready, bob.ready]);
          await Promise.all([
            alice.join(roomChannel(lobby.id)),
            bob.join(roomChannel(lobby.id)),
          ]);
        });
        alice.send("typing", { roomId: lobby.id });

        expect(yield* Effect.promise(() => typing)).toEqual({
          roomId: lobby.id,
          nickname: "alice",
        });
        alice.close();
        bob.close();
      }),
    ));

  it("refuses typing in a room the socket did not join", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const server = running.app.listen(0).url;
        const lobby = yield* createRoom(running, "lobby");
        const bob = connect(running, "bob", server);
        const refused = new Promise((resolve) => bob.onHandlerError(resolve));

        yield* Effect.promise(() => bob.ready);
        bob.send("typing", { roomId: lobby.id });

        expect(yield* Effect.promise(() => refused)).toMatchObject({
          event: "typing",
          code: "FORBIDDEN",
        });
        bob.close();
      }),
    ));

  it("closes a socket that types into a room id that is not a UUID", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const server = running.app.listen(0).url;
        const bob = connect(running, "bob", server);
        const closed = new Promise((resolve) => bob.onClose(resolve));

        yield* Effect.promise(() => bob.ready);
        bob.send("typing", { roomId: "" });

        expect(yield* Effect.promise(() => closed)).toEqual({
          code: 1008,
          reason: "Message refused",
        });
      }),
    ));

  it("refuses to join a room that does not exist", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const server = running.app.listen(0).url;
        const bob = connect(running, "bob", server);
        const error = yield* Effect.promise(async () => {
          await bob.ready;
          return bob
            .join(roomChannel(unknownRoom()))
            .catch((cause: unknown) => cause);
        });
        expect(error).toBeInstanceOf(BrickSocketError);
        expect(error).toMatchObject({ kind: "refused" });
        bob.close();
      }),
    ));
});

describe("retention", () => {
  it("deletes more than one batch of old messages", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        const db = yield* database.Database;
        yield* db.insert(messages).values(
          Array.from({ length: 2500 }, (_, index) => ({
            roomId: lobby.id,
            author: "alice",
            text: `old ${index}`,
            postedAt: index,
          })),
        );
        yield* post(running, lobby.id, "recent");

        yield* runSchedules(running);
        const remaining = yield* db
          .select({ text: messages.text })
          .from(messages);
        expect(remaining).toEqual([{ text: "recent" }]);
      }),
    ));

  it("deletes the messages older than the retention window", () =>
    inChat((running) =>
      Effect.gen(function* () {
        const lobby = yield* createRoom(running, "lobby");
        const bob = clientFor(running, "bob");
        const texts = () =>
          Effect.promise(() => bob.chat.history({ roomId: lobby.id })).pipe(
            Effect.map(({ items }) => items.map((message) => message.text)),
          );

        yield* post(running, lobby.id, "old");
        yield* TestClock.adjust("29 days");
        yield* post(running, lobby.id, "recent");
        yield* runSchedules(running);
        expect(yield* texts()).toEqual(["recent", "old"]);

        yield* TestClock.adjust("2 days");
        yield* runSchedules(running);
        expect(yield* texts()).toEqual(["recent"]);
      }),
    ));
});
