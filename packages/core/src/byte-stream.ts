import { Channel, Effect, Scope, Stream } from "effect";

/**
 * Ends after the current turn of the event loop. Wait for it before you cancel a request's body: on Node, the body
 * delivers the chunk after a read in the same turn, and throws where nothing can catch it when the body is cancelled.
 */
export const turnEnd = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The stream, whose resources are released only after `turnEnd`, however it ends: it may read a request's body. */
export const releasedLate = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E, R> =>
  Stream.fromChannel(
    Channel.fromTransform((_, scope) =>
      Effect.gen(function* () {
        const inner = yield* Scope.make();
        yield* Scope.addFinalizerExit(scope, (exit) =>
          Effect.andThen(Effect.promise(turnEnd), Scope.close(inner, exit)),
        );
        return yield* Channel.toPullScoped(Stream.toChannel(stream), inner);
      }),
    ),
  );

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

/** The chunks as pieces of exactly `partSize`, and a last one of what is left, which may be empty. */
export async function* parts(
  chunks: AsyncIterable<Uint8Array>,
  partSize: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  let part = new Uint8Array(partSize);
  let filled = 0;
  for await (let chunk of chunks)
    while (chunk.byteLength) {
      const taken = chunk.subarray(0, partSize - filled);
      part.set(taken, filled);
      filled += taken.byteLength;
      chunk = chunk.subarray(taken.byteLength);
      if (filled === partSize) {
        yield part;
        part = new Uint8Array(partSize);
        filled = 0;
      }
    }
  yield part.subarray(0, filled);
}
