import { Schema } from "effect";
import { brick, defineService } from "@brickkit/effect";

const service = defineService("socket_fixture");
service.socket({
  name: "live",
  allowMissingOrigin: true,
  input: { echo: Schema.String },
  output: { echoed: Schema.String },
  handlers: { echo: ({ input, socket }) => socket.send("echoed", input) },
});
export default brick({
  services: [service],
  prefix: "/v2",
  docs: false,
  requestLogging: false,
});
