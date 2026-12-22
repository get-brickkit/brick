import * as Cloudflare from "@alchemy.run/cloudflare";
import type { FileDriver } from "@brickkit/core";
import { abortable, inlineType } from "@brickkit/core/host";
import { type Context, Effect } from "effect";

/** R2 takes parts of at least 5 MiB, all of one size but the last, and 10,000 of them. */
const PART_SIZE = 8 * 1024 * 1024;

/** The chunks as pieces of exactly `PART_SIZE`, and a last one of what is left. */
async function* parts(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  let part = new Uint8Array(PART_SIZE);
  let filled = 0;
  for await (let chunk of chunks)
    while (chunk.byteLength) {
      const taken = chunk.subarray(0, PART_SIZE - filled);
      part.set(taken, filled);
      filled += taken.byteLength;
      chunk = chunk.subarray(taken.byteLength);
      if (filled === PART_SIZE) {
        yield part;
        part = new Uint8Array(PART_SIZE);
        filled = 0;
      }
    }
  yield part.subarray(0, filled);
}

/** What the driver uses of an R2 bucket. */
export interface R2 {
  put(
    key: string,
    bytes: ArrayBuffer | Uint8Array,
    options: Stored,
  ): Promise<unknown>;
  get(
    key: string,
  ): Promise<(Stored & { arrayBuffer(): Promise<ArrayBuffer> }) | null>;
  head(key: string): Promise<Stored | null>;
  delete(key: string): Promise<void>;
  createMultipartUpload(
    key: string,
    options: Stored,
  ): Promise<{
    uploadPart(number: number, bytes: Uint8Array): Promise<any>;
    complete(parts: any[]): Promise<unknown>;
    abort(): Promise<void>;
  }>;
}
interface Stored {
  readonly httpMetadata?: { readonly contentType?: string };
}

/** `FileDriver` over an R2 bucket, which is looked up for each call, in the event that calls. */
export function r2Files(
  bucket: () => Promise<R2>,
  link: (request: Cloudflare.R2.PresignGetObjectRequest) => Promise<string>,
): FileDriver {
  return {
    kind: "file",
    prefix: "",
    write: async (key, file, contentType) => {
      await (
        await bucket()
      ).put(key, await file.arrayBuffer(), {
        httpMetadata: { contentType },
      });
    },
    writeStream: async (key, chunks, contentType, signal) => {
      const r2 = await bucket();
      const options = { httpMetadata: { contentType } };
      const pieces = parts(abortable(chunks, signal));
      const first = (await pieces.next()).value as Uint8Array;
      if (first.byteLength < PART_SIZE) {
        await r2.put(key, first, options);
        return first.byteLength;
      }
      // The object that was there stays until the upload completes, and a failure leaves no part behind.
      const upload = await r2.createMultipartUpload(key, options);
      try {
        const uploaded = [await upload.uploadPart(1, first)];
        let size = first.byteLength;
        for await (const piece of pieces) {
          if (!piece.byteLength) break;
          uploaded.push(await upload.uploadPart(uploaded.length + 1, piece));
          size += piece.byteLength;
        }
        signal?.throwIfAborted();
        await upload.complete(uploaded);
        return size;
      } catch (error) {
        await upload.abort().catch(() => {});
        throw error;
      }
    },
    read: async (key) => {
      const found = await (await bucket()).get(key);
      return (
        (found &&
          new Blob([await found.arrayBuffer()], {
            type: found.httpMetadata?.contentType ?? "",
          })) ??
        undefined
      );
    },
    remove: async (key) => {
      await (await bucket()).delete(key);
    },
    sign: async (key, expiresInMs, contentDisposition) => {
      const signed = (disposition: string, contentType?: string) =>
        link({
          key,
          expiresIn: Math.ceil(expiresInMs / 1000),
          contentDisposition: disposition,
          ...(contentType && { contentType }),
        });
      if (!contentDisposition.startsWith("inline"))
        return signed(contentDisposition);
      // As `s3()`: inline is for a stored type that is safe to show, and the link names it.
      const stored = await (await bucket()).head(key);
      const type = inlineType(stored?.httpMetadata?.contentType ?? "");
      return type
        ? signed(contentDisposition, type)
        : signed(contentDisposition.replace(/^inline/, "attachment"));
    },
  };
}

/** The driver for a bucket of the stack. `context` is the Worker's: a binding works in any event. */
export const r2Driver = Effect.fnUntraced(function* (
  given: Cloudflare.R2.Bucket,
  context: Context.Context<never>,
) {
  const { raw } = yield* Cloudflare.R2.ReadWriteBucket(given);
  const presign = yield* Cloudflare.R2.PresignGetObject(given);
  const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
    Effect.runPromise(
      Effect.provideContext(effect as Effect.Effect<A, unknown>, context),
    );
  return r2Files(
    () => run(raw) as unknown as Promise<R2>,
    (request) => run(presign(request)),
  );
});
