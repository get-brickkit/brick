// The bodies of requests and answers on Node, read so that they end as on Bun.
import { types } from "node:util";
import { turnEnd } from "../byte-stream";

/** `maxRequestBodySize` of `Bun.serve`. */
export const MAX_BODY_BYTES = 128 * 1024 * 1024;
/** The most chunks of a body that are read before it is taken for a stream. */
const WHOLE_CHUNKS = 16;

/** Never in the turn of a read: see `turnEnd`, which holds for a body that the app made of a Node stream too. */
const cancelled = (reader: ReadableStreamDefaultReader) =>
  turnEnd().then(() => reader.cancel());

/** A chunked body, which declares no length: `over` is called once it passes the limit, and the read fails. */
export function capped(request: Request, over: () => void): Request {
  const reader = request.body!.getReader();
  let bytes = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        if ((bytes += value.byteLength) <= MAX_BODY_BYTES)
          return controller.enqueue(value);
        over();
        controller.error(new Error("Request body exceeded maxRequestBodySize"));
        void cancelled(reader).catch(() => {});
      },
      cancel: () => cancelled(reader),
    },
    { highWaterMark: 0 },
  );
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    body,
    duplex: "half",
  } as RequestInit);
}

export const drop = (body: unknown) => {
  if (body instanceof ReadableStream) void body.cancel().catch(() => {});
};

/** Says that a read is not there yet. */
const LATER: unique symbol = Symbol();
const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A copy, as the source may refill its buffer before this one is sent. */
export const bytesOf = (chunk: unknown): Uint8Array => {
  if (typeof chunk === "string") return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(
      chunk.buffer,
      chunk.byteOffset,
      chunk.byteLength,
    ).slice();
  if (types.isAnyArrayBuffer(chunk)) return new Uint8Array(chunk).slice();
  throw new TypeError(
    "A chunk of a response body has to be a string, an ArrayBuffer or a view of one",
  );
};

/** What is left of a body, as a stream. `waits` is called while it has nothing to send. */
function paced(
  read: () => Promise<Uint8Array | undefined>,
  cancel: () => Promise<void>,
  chunks: Uint8Array[],
  next: Promise<Uint8Array | undefined>,
  waits: () => void,
): ReadableStream<Uint8Array> {
  let pulls = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        // A source that always has a chunk ready would never let Node see that its client left.
        if (++pulls % WHOLE_CHUNKS === 0) await turnOfLoop();
        const ready = chunks.shift();
        if (ready) return controller.enqueue(ready);
        waits();
        const chunk = await next;
        if (!chunk) return controller.close();
        controller.enqueue(chunk);
        next = read();
      },
      cancel,
    },
    // Read only when asked, which is after the head is written.
    { highWaterMark: 0 },
  );
}

/**
 * The body of an answer: whole when it has ended by the next turn of the loop, so that it goes out with its length, as
 * from `Bun.serve`. Any other goes on as a stream. `failed` is told once of a body that breaks, now or later.
 */
export async function settled(
  body: ReadableStream<unknown>,
  waits: () => void,
  failed: (error: unknown) => void,
): Promise<Uint8Array | ReadableStream<Uint8Array>> {
  let reader: ReadableStreamDefaultReader<unknown>;
  try {
    reader = body.getReader();
  } catch (error) {
    // Somebody else reads it.
    failed(error);
    throw error;
  }
  const cancel = () => cancelled(reader);
  const read = () => {
    const chunk = reader
      .read()
      .then(({ done, value }) => (done ? undefined : bytesOf(value)));
    // Here, as it may fail before it is waited for.
    chunk.catch((error) => {
      failed(error);
      void cancel().catch(() => {});
    });
    return chunk;
  };
  const turn = turnOfLoop().then((): typeof LATER => LATER);
  const chunks: Uint8Array[] = [];
  let next = read();
  while (chunks.length < WHOLE_CHUNKS) {
    const chunk = await Promise.race([next, turn]);
    if (chunk === LATER) break;
    if (!chunk) return Buffer.concat(chunks);
    chunks.push(chunk);
    next = read();
  }
  return paced(read, cancel, chunks, next, waits);
}
