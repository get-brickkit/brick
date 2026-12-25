// Serves the built site in workerd for `vite preview`, which `vite build` also
// starts to render the pages. It is `wrangler dev` without the file watcher,
// which has no flag to turn it off. The build writes each page into the assets
// folder that wrangler watches, and a pause of 100 ms between two pages reloads
// the server and drops the requests that are open.
// Run it with Node: wrangler does not serve under Bun.
import { once } from "node:events";
import { parseArgs } from "node:util";
import { unstable_startWorker } from "wrangler";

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

const worker = await unstable_startWorker({
  dev: {
    watch: false,
    server: { hostname: values.host, port: Number(values.port) },
  },
});
// As `wrangler dev` does: rejects, and so exits with 1, on an error that stops
// the server, such as a worker that throws while it loads.
await once(worker.raw, "teardown");
