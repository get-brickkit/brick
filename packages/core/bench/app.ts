/* oxlint-disable require-yield -- the handlers are generators because that is how the docs write them */
/** The Brick app of `http.ts`. `brick build` reads it too, so it does not listen. `BENCH_QUIET` turns off the request log and the docs. */
import { Schema } from "effect";
import * as Brick from "../src/index";
import { HELLO, POSTS } from "./data";

const users = Brick.Service("users");
Brick.Service("plaintext").action({
  name: "get",
  method: "GET",
  path: "/",
  output: Schema.String,
  execute: function* () {
    return HELLO;
  },
});
Brick.Service("json").action({
  name: "get",
  method: "GET",
  path: "/",
  output: Schema.Struct({ message: Schema.String }),
  execute: function* () {
    return { message: HELLO };
  },
});
users.action({
  name: "get",
  method: "GET",
  path: "/:id",
  input: Schema.Struct({ id: Schema.String, name: Schema.String }),
  output: Schema.Struct({ id: Schema.String, name: Schema.String }),
  execute: function* ({ input }) {
    return { id: input.id, name: input.name };
  },
});
users.action({
  name: "create",
  path: "/",
  input: Schema.Struct({ name: Schema.String, role: Schema.String }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    name: Schema.String,
    role: Schema.String,
  }),
  execute: function* ({ input }) {
    return { ok: true, name: input.name, role: input.role };
  },
});
Brick.Service("posts").action({
  name: "list",
  method: "GET",
  path: "/",
  output: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        id: Schema.Int,
        title: Schema.String,
        body: Schema.String,
        createdAt: Schema.String,
        author: Schema.Struct({ id: Schema.Int, name: Schema.String }),
      }),
    ),
  }),
  execute: function* () {
    return { items: POSTS };
  },
});

export default Brick.App({
  prefix: "/",
  ...(process.env.BENCH_QUIET && {
    requestLogging: false,
    docs: false,
    telemetry: false,
  }),
});
