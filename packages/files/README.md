# @brickkit/files

Files for a [Brick](https://www.brickkit.dev) app: kept per tenant in S3, R2, MinIO or a local folder, with short-lived signed links.

```sh
bun add @brickkit/files
```

```ts
import * as Brick from "@brickkit/core";
import { files, s3 } from "@brickkit/files";
import { Schema } from "effect";

export const receipts = files("receipts", {
  driver: s3({ bucket: "receipts" }),
});

export const orders = Brick.Service("orders", { uses: [receipts] });

export const attach = orders.action({
  name: "attach",
  input: Schema.Struct({ file: Brick.UploadedFile({ maxSize: 1e6 }) }),
  execute: function* ({ input }) {
    const { id } = yield* receipts.in("org-1").put(input.file);
    return yield* receipts.in("org-1").url(id);
  },
});
```

`Brick.App({ services: [orders] })` finds the files in the `uses` of its services, and serves the links of a local driver at `/_brick/files`.
