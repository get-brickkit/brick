import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { socket } from "@brickkit/sockets";

const service = Brick.Service("socket_fixture");
socket(service, {
  name: "live",
  allowMissingOrigin: true,
  input: { echo: Schema.String },
  output: { echoed: Schema.String },
  handlers: { echo: ({ input, socket }) => socket.send("echoed", input) },
});
export default Brick.App({
  services: [service],
  prefix: "/v2",
  docs: false,
  requestLogging: false,
});
