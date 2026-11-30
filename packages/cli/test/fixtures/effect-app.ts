import { Effect, Schema } from "effect";
import { brick, defineService } from "@brickkit/effect";

// An `@brickkit/effect` app for the CLI's commands: an action that logs, one
// that fails, a socket, and a tool the dashboard's MCP offers. `EFFECT_DASHBOARD`
// is `<port>:<token>`, and asks for the monitoring dashboard `brick start` serves.
const hello = defineService("hello");

hello.action({
  name: "greet",
  method: "GET",
  description: "Greet someone",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String, at: Schema.Date }),
  errors: { RUDE: { message: "No manners", status: 422 } },
  execute: ({ input, ctx, error }) =>
    input.name === "rude"
      ? error.RUDE()
      : Effect.sync(() => {
          ctx.logger.info(`greeting ${input.name}`);
          return { message: `Hello, ${input.name}`, at: new Date(0) };
        }),
});

hello.socket({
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

export default brick({
  services: [hello],
  requestLogging: false,
  telemetry: true,
  ...(port && {
    dashboard: { port: Number(port), auth: { token }, mcp: true },
  }),
});
