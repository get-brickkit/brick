// Serves the built site in workerd for `vite preview`, which `vite build` also
// starts to render the pages. It is `wrangler dev` without the file watcher,
// which has no flag to turn it off. The build writes each page into the assets
// folder that wrangler watches, and a pause of 100 ms between two pages reloads
// the server and drops the requests that are open.
// Run it with Node: wrangler does not serve under Bun.
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { pipeline } from "node:stream";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { port: { type: "string" }, host: { type: "string" } },
});
// `vite build` stops this server with SIGTERM. Wrangler would exit with 143,
// which the build prints as an error. Its cleanup also runs on this exit.
process.once("SIGTERM", () => process.exit(0));
// A build that fails does not stop this server, which would keep the build's
// output open for ever.
const parent = process.ppid;
setInterval(() => process.ppid === parent || process.exit(1), 1000);

// Nitro fails the build when the port is still free after 10 seconds, and no
// option changes that. On a busy machine wrangler can take longer. So this
// script takes the port before it loads wrangler, which gets a port of its own,
// and the connections wait until the site answers.
const site = Promise.withResolvers();
const server = createServer(async (client) => {
  client.on("error", () => {});
  const { hostname, port } = await site.promise;
  if (client.destroyed) return;
  pipeline(client, connect(Number(port), hostname), client, () => {});
});
server.listen(Number(values.port), values.host);
await once(server, "listening");

const limit = 120;
const startLimit = setTimeout(() => {
  console.error(`The preview server did not start in ${limit} seconds.`);
  process.exit(1);
}, limit * 1000);

const { unstable_startWorker } = await import("wrangler");
const worker = await unstable_startWorker({
  dev: { watch: false, server: { hostname: values.host, port: 0 } },
});
// As `wrangler dev` does: rejects, and so exits with 1, on an error that stops
// the server, such as a worker that throws while it loads.
const teardown = once(worker.raw, "teardown");
// Any response means that the site's worker runs. Its URL is there earlier.
await Promise.race([worker.fetch("http://localhost/robots.txt"), teardown]);
clearTimeout(startLimit);
site.resolve(await worker.url);
await teardown;
