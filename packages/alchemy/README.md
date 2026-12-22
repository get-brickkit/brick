# @brickkit/alchemy

Runs a [Brick](https://www.brickkit.dev) app on Cloudflare through [Alchemy](https://alchemy.run). You hand it the app, and it creates what the app uses: a Worker, a Queue for listeners, a Cron Trigger per schedule, R2 buckets, and Durable Objects for rate limits, sockets and workflows.

```sh
bun add @brickkit/alchemy @brickkit/core alchemy@2.0.0-beta.88 @alchemy.run/cloudflare@2.0.0-beta.88 @alchemy.run/sql@2.0.0-beta.88 @effect/sql-pg effect
```

Alchemy 2 is a beta, so this package takes the exact version it was tested with.

The Worker goes in a file of its own, such as `worker.ts`:

```ts
import * as BrickCloudflare from "@brickkit/alchemy/cloudflare";
import { app } from "./src/app";
import { ShopHyperdrive } from "./hyperdrive";

export default BrickCloudflare.Worker("Shop", {
  main: import.meta.url,
  app,
  databases: { shop: ShopHyperdrive },
});
```

[Run on Cloudflare](https://www.brickkit.dev/docs/guides/run-on-cloudflare) shows the whole project, and [Put a front end beside the API](https://www.brickkit.dev/docs/guides/front-end-on-cloudflare) adds a site. The [reference](https://www.brickkit.dev/docs/reference/cloudflare-worker) lists each option and limit.
