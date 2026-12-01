import { defineService, t } from "../src";

const service = defineService("calls", {
  context: () => ({ user: { id: "user" } }),
});

// Neither schema nor parse: the frame as the client sent it.
const handle = service.rawSocket({
  name: "plain",
  message({ data, ctx }) {
    const frame: string | Uint8Array = data;
    const id: string = ctx.user.id;
    // @ts-expect-error A raw frame is not narrowed to text.
    const text: string = data;
    void [frame, id, text];
  },
});
const live: number = handle.live;
const max: number | undefined = handle.max;
void [live, max];

// schema: the static type of the schema.
service.rawSocket({
  name: "validated",
  schema: t.Object({ event: t.String(), n: t.Optional(t.Number()) }),
  preAuth: {
    timeoutMs: 1000,
    message({ data }) {
      const event: string = data.event;
      void event;
    },
  },
  message({ data }) {
    const event: string = data.event;
    const n: number | undefined = data.n;
    // @ts-expect-error Unknown field.
    void data.missing;
    void [event, n];
  },
});

// parse: its return type.
service.rawSocket({
  name: "parsed",
  parse: (raw) => ({ length: raw.length }),
  message({ data }) {
    const length: number = data.length;
    void length;
  },
});

// state: inferred from `state`, mutable, and `authenticate` takes a partial.
service.rawSocket({
  name: "stateful",
  state: () => ({ sid: "", count: 0 }),
  preAuth: {
    timeoutMs: 1000,
    message({ socket }) {
      socket.authenticate({ sid: "MZ1" });
      // @ts-expect-error Only state fields.
      socket.authenticate({ other: 1 });
    },
  },
  message({ socket }) {
    socket.state.count++;
    const sid: string = socket.state.sid;
    // @ts-expect-error The state is typed.
    socket.state.count = "x";
    const sent: boolean = socket.send("ok");
    socket.send(new Uint8Array(1));
    socket.close(1000, "done");
    socket.link("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01");
    const authenticated: boolean = socket.authenticated;
    void [sid, sent, authenticated, socket.id, socket.request];
  },
  error({ phase, error }) {
    const known: "open" | "message" | "close" | "preAuth" = phase;
    void [known, error];
    return "continue";
  },
});

service.rawSocket({
  name: "wrongError",
  message() {},
  // @ts-expect-error The hook returns "continue", "close" or nothing.
  error: () => "retry",
});
