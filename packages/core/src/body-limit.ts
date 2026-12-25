import { turnEnd } from "./byte-stream";
import { BrickError } from "./errors";

/** The 413 every body cap answers with: the `PAYLOAD_TOO_LARGE` JSON. */
export const payloadTooLarge = (limit: number) =>
  new BrickError({
    code: "PAYLOAD_TOO_LARGE",
    message: `Request body exceeds ${limit} bytes`,
    status: 413,
  });

/** Whether the request says, in `Content-Length`, that its body is over `limit`: refused before it is read. */
export const declaresOver = (request: Request, limit: number) =>
  Number(request.headers.get("content-length")) > limit;

/**
 * The body's bytes, or `undefined` once it is over `limit`. A chunked body has
 * no `Content-Length` to check, so the stream is counted as it arrives and
 * cancelled the moment it passes `limit`: at most one chunk past it is held.
 * Reads `request.body`, so pass a `clone()` to leave the original unread.
 */
export async function readCapped(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (declaresOver(request, limit)) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void turnEnd()
          .then(() => reader.cancel())
          .catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** A form as an object: a field sent twice is a list. */
export const formObject = (form: FormData | URLSearchParams) =>
  Object.fromEntries(
    [...Map.groupBy(form, ([name]) => name)].map(([name, fields]) => [
      name,
      fields.length > 1 ? fields.map(([, value]) => value) : fields[0]![1],
    ]),
  );

/** Throws on a `maxBodyBytes` that is not a positive integer. */
export function checkBodyLimit(where: string, limit: number | undefined): void {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new Error(`${where}: maxBodyBytes must be a positive integer.`);
}
