/**
 * Ends after the current turn of the event loop. Wait for it before you cancel a request's body: on Node, the body
 * delivers the chunk after a read in the same turn, and throws where nothing can catch it when the body is cancelled.
 */
export const turnEnd = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Stops iterating `source` when `signal` aborts, even while it waits for the next chunk. */
export async function* abortable(
  source: AsyncIterable<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  // A new promise each turn: a promise that outlives the turns would hold every chunk raced against it.
  let stop: ((reason: unknown) => void) | undefined;
  const onAbort = () => stop?.(signal!.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await new Promise<IteratorResult<Uint8Array>>(
        (resolve, reject) => {
          stop = reject;
          iterator.next().then(resolve, reject);
        },
      );
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Not awaited: a source stuck on its next chunk would hold this up.
    void Promise.resolve(iterator.return?.()).catch(() => {});
  }
}

/**
 * The chunks as pieces of exactly `partSize`, and a last one of what is left, which may be empty. It fills the pieces
 * in `spare` again, which the caller is done with, before it makes a new one.
 */
export async function* parts(
  chunks: AsyncIterable<Uint8Array>,
  partSize: number,
  spare: Uint8Array<ArrayBuffer>[] = [],
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  // Only the first piece grows up to `partSize`, so a short stream takes little memory.
  let part = new Uint8Array(0);
  let filled = 0;
  for await (let chunk of chunks)
    while (chunk.byteLength) {
      const taken = chunk.subarray(0, partSize - filled);
      const needed = filled + taken.byteLength;
      if (part.byteLength < needed) {
        const larger = new Uint8Array(
          Math.min(partSize, Math.max(needed, 2 * part.byteLength)),
        );
        larger.set(part);
        part = larger;
      }
      part.set(taken, filled);
      filled = needed;
      chunk = chunk.subarray(taken.byteLength);
      if (filled === partSize) {
        yield part;
        part = spare.pop() ?? new Uint8Array(partSize);
        filled = 0;
      }
    }
  yield part.subarray(0, filled);
}
