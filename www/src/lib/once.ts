/**
 * Asks once for something that only changes with a deploy, and keeps the answer
 * until the visitor leaves. A failed try is not kept. On the server, which has
 * the content at hand, it asks each time.
 */
export function once<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => {
    if (typeof window === "undefined") return ask();
    answer ??= ask().catch((error: unknown) => {
      answer = undefined;
      throw error;
    });
    return answer;
  };
}
