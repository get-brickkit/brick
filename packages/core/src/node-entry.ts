// `@brickkit/core/node`: for a host that takes a `node:http` server.
import type { Server } from "node:http";
import { nodeServer } from "./platform/node";
import { hostingOf, type App } from "./server";

/**
 * A `node:http` server of the app, which does not listen: give it to the host,
 * or call its `listen`. The app starts at once, as under `app.listen`, and
 * `app.stop()` closes the server. An app has one server: a later `createServer`
 * or `listen` closes this one.
 *
 * @throws In the `worker` role, which serves no HTTP, and once the app has stopped.
 */
export function createServer(app: App<any, never>): Server {
  let http: Server | undefined;
  hostingOf(app).open((handlers) => {
    const made = nodeServer(handlers);
    http = made.http;
    return made.server;
  });
  return http!;
}
