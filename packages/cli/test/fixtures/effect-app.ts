import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { socket } from "@brickkit/sockets";

class Rude extends Schema.TaggedError<Rude>()(
  "Rude",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

// An `@brickkit/core` app for the CLI's commands: an action that logs, one
// that fails, a socket, and a tool the dashboard's MCP offers. `EFFECT_DASHBOARD`
// is `<port>:<token>`, and asks for the monitoring dashboard `brick start` serves.
const hello = Brick.Service("hello");

hello.action({
  name: "greet",
  method: "GET",
  description: "Greet someone",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String, at: Schema.Date }),
  errors: [Rude],
  execute: ({ input }) =>
    input.name === "rude"
      ? Effect.fail(new Rude({ message: "No manners" }))
      : Effect.as(Effect.log(`greeting ${input.name}`), {
          message: `Hello, ${input.name}`,
          at: new Date(0),
        }),
});

socket(hello, {
  name: "live",
  description: "Echoes what it hears",
  allowMissingOrigin: true,
  input: { say: Schema.String },
  output: { said: Schema.Struct({ text: Schema.String }) },
  handlers: {
    say: ({ input, socket }) => socket.send("said", { text: input }),
  },
});

hello.tool({
  name: "count_greetings",
  description: "How many greetings there have been",
  dashboard: true,
  annotations: { readOnlyHint: true },
  output: Schema.Number,
  execute: () => Effect.succeed(7),
});

const [port, token] = (process.env.EFFECT_DASHBOARD ?? "").split(":");

export default Brick.App({
  services: [hello],
  requestLogging: false,
  telemetry: true,
  ...(port && {
    dashboard: { port: Number(port), auth: { token }, mcp: true },
  }),
});
