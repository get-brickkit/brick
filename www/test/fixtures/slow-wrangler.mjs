// A preload that stands in for wrangler: it blocks while it loads, as wrangler
// does on a busy machine, and then answers on the port that it is given.
import { registerHooks } from "node:module";

const source = `
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
console.log("wrangler loaded");
export async function unstable_startWorker({ dev }) {
  const server = createServer((request, response) => response.end(request.url));
  server.listen(dev.server.port, dev.server.hostname);
  await once(server, "listening");
  const url = new URL("http://" + dev.server.hostname + ":" + server.address().port);
  return { raw: new EventEmitter(), url, fetch: (input) => fetch(new URL(new URL(input).pathname, url)) };
}`;

registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "wrangler"
      ? { url: "stub:wrangler", shortCircuit: true }
      : next(specifier, context),
  load: (url, context, next) =>
    url === "stub:wrangler"
      ? { format: "module", source, shortCircuit: true }
      : next(url, context),
});
