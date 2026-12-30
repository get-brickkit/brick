// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Context, Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import { rawSocket } from "../src";

class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}

const service = Brick.Service("calls", {
  middleware: [
    Brick.Middleware({
      provides: Actor,
      resolve: () => Effect.succeed({ id: "user" }),
    }),
  ],
});

// Neither schema nor parse: the frame as the client sent it.
const handle = rawSocket(service, {
  name: "plain",
  *message({ data }) {
    const frame: string | Uint8Array = data;
    const id: string = (yield* Actor).id;
    // @ts-expect-error A raw frame is not narrowed to text.
    const text: string = data;
    void [frame, id, text];
  },
});
const live: number = handle.live;
const max: number | undefined = handle.max;
void [live, max];

// schema: the Type of the schema.
rawSocket(service, {
  name: "validated",
  schema: Schema.Struct({
    event: Schema.String,
    n: Schema.optional(Schema.Number),
  }),
  preAuth: {
    timeoutMs: 1000,
    message({ data }) {
      const event: string = data.event;
      void event;
      return Effect.void;
    },
  },
  message({ data }) {
    const event: string = data.event;
    const n: number | undefined = data.n;
    // @ts-expect-error Unknown field.
    void data.missing;
    void [event, n];
    return Effect.void;
  },
});

// schema: the decoded Type, not the JSON it arrives as.
rawSocket(service, {
  name: "dated",
  schema: Schema.Struct({ at: Schema.Date }),
  message({ data }) {
    const at: Date = data.at;
    void at;
    return Effect.void;
  },
});

// parse: its return type.
rawSocket(service, {
  name: "parsed",
  parse: (raw) => ({ length: raw.length }),
  message({ data }) {
    const length: number = data.length;
    void length;
    return Effect.void;
  },
});

// state: inferred from `state`, mutable, and `authenticate` takes a partial.
rawSocket(service, {
  name: "stateful",
  state: () => Effect.succeed({ sid: "", count: 0 }),
  preAuth: {
    timeoutMs: 1000,
    message({ socket }) {
      // @ts-expect-error Only state fields.
      void socket.authenticate({ other: 1 });
      return socket.authenticate({ sid: "MZ1" });
    },
  },
  message({ socket }) {
    socket.state.count++;
    const sid: string = socket.state.sid;
    // @ts-expect-error The state is typed.
    socket.state.count = "x";
    const sent: Effect.Effect<boolean> = socket.send("ok");
    const closing: Effect.Effect<void> = socket.close(1000, "done");
    const linking: Effect.Effect<void> = socket.link(
      "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
    );
    const authenticated: boolean = socket.authenticated;
    void [
      sid,
      sent,
      closing,
      linking,
      authenticated,
      socket.id,
      socket.request,
    ];
    return socket.send(new Uint8Array(1));
  },
  error({ phase, error }) {
    const known: "open" | "message" | "close" | "preAuth" = phase;
    void [known, error];
    return Effect.succeed("continue" as const);
  },
});

rawSocket(service, {
  name: "wrongError",
  message: () => Effect.void,
  // @ts-expect-error The hook succeeds with "continue", "close" or nothing.
  error: () => Effect.succeed("retry" as const),
});

rawSocket(service, {
  name: "notEffect",
  // @ts-expect-error Callbacks return Effects.
  message: () => undefined,
});
