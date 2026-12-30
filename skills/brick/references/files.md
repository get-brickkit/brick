# Files

Docs: `https://www.brickkit.dev/docs/files-and-storage.md`, `/docs/guides/upload-a-file.md`

Files are a package of their own: `bun add @brickkit/core @brickkit/files`, with the same version for every `@brickkit` package. `UploadedFile`, `UploadedFiles` and `static` are in `@brickkit/core`.

```ts title="src/documents.ts"
import * as Brick from "@brickkit/core";
import { files, s3 } from "@brickkit/files";
import { Context, Effect, Schema } from "effect";

class Actor extends Context.Service<Actor, { id: string; team: string }>()(
  "app/Actor",
) {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  // A demo check. Look up a session here.
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer demo"
      ? Effect.succeed({ id: "u1", team: "acme" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});

export const uploads = files("documents", {
  driver: s3({ local: "./uploads" }), // s3({ bucket }) in production
});
const documents = Brick.Service("documents", {
  middleware: [Authenticated],
  uses: [uploads],
});

// multipart/form-data, with the file in the field `file`
export const upload = documents.action({
  name: "upload",
  input: Schema.Struct({
    file: Brick.UploadedFile({
      maxSize: 50 * 1024 * 1024,
      accept: ["image/*", "application/pdf"],
    }),
  }),
  output: Schema.Struct({ id: Schema.String, url: Schema.String }),
  execute: function* ({ input }) {
    const mine = uploads.in((yield* Actor).team);
    const { id } = yield* mine.put(input.file); // keep the id in your own table
    return { id, url: yield* mine.url(id, { download: input.file.name }) };
  },
});

export default Brick.App({ services: [documents] });
```

## Take an upload

- `UploadedFile({ maxSize, accept })` and `UploadedFiles({ maxSize, maxItems, accept })` are top-level fields of `input`. The call is then `multipart/form-data`. Tools cannot take files.
- `maxSize` is checked before `execute` runs, and also caps the request body. The upload is in memory while the action runs.
- The name and the type come from the client. `accept` does not look at the bytes.
- **50 MB:** set `maxSize`, as above. Nothing else is needed.
- **More than 128 MiB:** Bun refuses the request body. Serve the app with `Bun.serve({ maxRequestBodySize, idleTimeout: 60, fetch: (request) => app.fetch(request) })`, after `await app.start()`. Sockets and event delivery do not start that way: see `hosting.md`. On Node the limit cannot be raised.

## Store and link

- List the files on the service: `Brick.Service(name, { uses: [uploads] })`. An action, webhook, listener or schedule that uses files not listed is a type error. No layer is needed.
- A raw endpoint or a background loop calls `uploads.in(tenant)` too. List the files in the `uses` of a service of the app. The compiler does not check an endpoint: files that no service lists answer 500, and have no links.
- `uploads.in(tenant)` names the owner, and one tenant never reaches another's files. It has `put`, `putStream`, `get`, `url` and `delete`.
- Without a `driver`, the host places the files, as Cloudflare does. Without a host, provide one in the app's `layer`: `Layer.succeed(uploads)(s3({ bucket }))`. The app serves the links of a `local` driver only when `files` got it, not the `layer`.
- `url(id, { expiresInMs, download, disposition })` presigns a link on S3 and signs a local link otherwise. One call works on both.
- A link downloads the file. `disposition: "inline"` shows it in the browser only when the stored type is PNG, JPEG, GIF, WebP or AVIF, PDF, plain text, audio or video. Every other type stays an attachment. On S3, an inline link costs one `HEAD` request.
- The name is no part of a key in the bucket or the folder.
- `Brick.Files`, the `files` option of a service and of `Brick.App`, and `Brick.Storage({ driver: s3() })` are gone. An app that has them follows `https://www.brickkit.dev/docs/upgrade-from-0-21.md`.

## Ids and keys

- An id is a UUID that `put` makes.
- `uploads.in(tenant, { ids: "key" })` takes keys that you choose, or that are in the bucket already, relative to `<prefix><tenant>/`. `put(blob, { id })` replaces the file there.
- A key is refused when it has an empty, `.` or `..` segment, a leading or trailing `/`, a backslash, a control character or a lone surrogate, or is over 1024 bytes.
- For a refused id, `url` fails with `NotFound`, `get` answers `undefined` and `put` fails with `StorageError`.

## Stream with `putStream`

```ts title="src/import.ts"
import { Stream } from "effect";
import { uploads } from "./documents";

export const importVideo = (team: string, source: Response) =>
  uploads.in(team).putStream(
    Stream.fromReadableStream({
      evaluate: () => source.body!,
      onError: (cause) => new Error("The download broke off", { cause }),
    }),
    { maxBytes: 2 * 1024 ** 3, contentType: "video/mp4" },
  );
```

- `putStream(stream, { maxBytes, contentType, id })` takes an Effect `Stream<Uint8Array, E>`. `maxBytes` is required.
- It uploads to S3 in parts of 8 MiB, and streams to disk locally, so memory stays bounded.
- It fails with the stream's own `E`, or with `StorageError` past `maxBytes`.
- When the stream fails or the fiber is interrupted, no partial file stays, and the old file at the id does. With S3, the new file can be there only when S3 already had the whole upload. An interrupted `put` stops in the same way, but R2 on Cloudflare finishes a `put`, or a `putStream` of less than 8 MiB, whose write to R2 has begun.
- The effect ends once the upload is given up. Calls to S3 are sent again up to three times when the network fails or S3 answers 429 or 5xx, but a `get` is not.
- To stream an upload, set `streamBody: true` on the raw endpoint and pass `request.body`. Without it, Brick reads the whole body into memory before the handler runs. An action always does.
- `request.body` is `null` when the client sent no body. Answer 400 then.
- A `StorageError` answers 500, also past `maxBytes`. To answer another status, catch it in the handler.

## S3 and Node

- `s3()` reads the credentials that you leave out from `S3_*` or `AWS_*` environment variables. `endpoint` points it at R2, B2 or MinIO.
- `virtualHostedStyle: true` puts the bucket in the host, for a store that needs it. The endpoint then names the bucket.
- Files work the same on Node 22 or later, through the same S3 client, when a Node server mounts the app with `app.fetch`: see `hosting.md`. Tested with MinIO, not with AWS S3 itself.

## Local files

- `s3({ local })` writes to a folder, for development and tests.
- A local link is a path. It is absolute only with `s3({ local, publicUrl })`.
- A local link expires on the Effect `Clock`.
- The folder's `.brick-link-key` is a secret. Brick writes a `.gitignore` there, unless one exists: for the whole folder when Brick made it, or only for the key when the folder was there.
