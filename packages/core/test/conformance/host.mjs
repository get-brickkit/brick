// `createServer` with a host that has listeners of its own, or whose app fails to start.
import { WebSocketServer } from "@effect/platform-node/NodeWS";
import { Effect } from "effect";
import * as Brick from "../../dist/index.js";
import { createServer } from "../../dist/node.js";
import { rawSocket } from "../../../sockets/dist/index.js";
import { listenOwn, who } from "./own-port.mjs";

const mode = process.argv[2];
const service = Brick.Service("one");
service.action({
  name: "read",
  method: "GET",
  execute: () => Effect.succeed("ok"),
});
rawSocket(service, {
  name: "echo",
  message: ({ data, socket }) => Effect.asVoid(socket.send(`brick ${data}`)),
});
const failing = Brick.Plugin({
  name: "test/failing",
  app: ({ on }) =>
    on("start", () => (mode === "failing" ? Effect.die("no") : Effect.void)),
});
const app = Brick.App({
  services: [service],
  requestLogging: false,
  endpoints: [who],
  plugins: [failing()],
});
let server = createServer(app);

if (mode === "failing") {
  await app.start().catch(() => {});
  await app.stop();
  for (const listen of [
    () => server.listen(0),
    () => createServer(app),
    () => app.listen(0),
  ])
    try {
      listen();
      console.log("listens");
    } catch (error) {
      console.log(error.message);
    }
} else {
  await app.start();
  const port = await listenOwn((port) => {
    server = createServer(app);
    return new Promise((resolve, reject) =>
      server.once("error", reject).listen(port, resolve),
    );
  });
  server.on("request", (request, response) => {
    if (request.url === "/host") response.end("host");
    // Answers in two parts.
    if (request.url === "/host-slow") {
      response.write("ho");
      setTimeout(() => response.end("st"), 100);
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (request.url === "/host-socket")
      wss.handleUpgrade(request, socket, head, (ws) =>
        ws.on("message", (data) => ws.send(`host ${data}`)),
      );
  });
  console.log(`port ${port}`);
}
