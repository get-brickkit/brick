# @brickkit/alchemy

Runs a [Brick](https://brickkit.dev) app on Cloudflare through [Alchemy](https://alchemy.run). You hand it the app, and it creates what the app uses: a Worker, a Queue for listeners, a Cron Trigger per schedule, R2 buckets, and Durable Objects for rate limits, sockets and workflows.

```sh
bun add @brickkit/alchemy @brickkit/core alchemy@2.0.0-beta.88 @alchemy.run/cloudflare@2.0.0-beta.88 @alchemy.run/sql@2.0.0-beta.88 @effect/sql-pg effect
```

Alchemy 2 is a beta, so this package takes the exact version it was tested with.

Read [Run on Cloudflare](https://brickkit.dev/docs/guides/run-on-cloudflare).
