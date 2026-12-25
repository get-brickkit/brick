// Serves the built site in workerd for `vite preview`, which `vite build` also
// starts to render the pages. It is `wrangler dev` without the file watcher,
// which has no flag to turn it off. The build writes each page into the assets
// folder that wrangler watches, and a pause of 100 ms between two pages reloads
// the server and drops the requests that are open.
// Run it with Node: wrangler does not serve under Bun.
import { parseArgs } from "node:util";
import { unstable_startWorker } from "wrangler";

const { values } = parseArgs({
  options: { port: { type: "string" }, host: { type: "string" } },
});
// `vite build` stops this server with SIGTERM. Wrangler would exit with 143,
// which the build prints as an error. Its cleanup also runs on this exit.
process.once("SIGTERM", () => process.exit(0));
await unstable_startWorker({
  dev: {
    watch: false,
    server: { hostname: values.host, port: Number(values.port) },
  },
});
