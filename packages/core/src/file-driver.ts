// What a file driver is, and the rules that a driver of another package shares with `@brickkit/files`.
import type { Context } from "effect";

/** The driver of the files named `TName`: what a handler that uses them needs. */
export interface FilesIn<TName extends string> {
  readonly "~brick/files": TName;
}

/** Files as a host sees them: the context key of their driver. */
export interface HostedFiles<
  TName extends string = any,
> extends Context.Service<FilesIn<TName>, FileDriver> {
  readonly name: TName;
  /** Whether they were made with a driver, which the app then provides. */
  readonly driver: FileDriver | undefined;
}

/** A driver for file storage, such as `s3()`. It sees full keys; the handle builds them. */
export interface FileDriver {
  readonly kind: "file";
  /** Put in front of every key. */
  readonly prefix: string;
  /** The directory files are written under, in local mode. */
  readonly local?: string;
  /** Throws when the driver cannot work as configured; `Brick.App()` calls it at startup. */
  check?(): void;
  /**
   * Returns the byte count when it can be another than `file.size`: Bun reads a file on disk only as it is sent.
   * Stops, and leaves any file at `key` as it was, when `signal` aborts. A driver that cannot stop makes the
   * interrupted call wait, and the file is stored.
   */
  write(
    key: string,
    file: Blob,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<number | void>;
  /**
   * Writes the chunks without holding them all, and returns their byte count. Takes the chunks as they come, so
   * memory stays bounded. Stops, and leaves no partial file and any file at `key` as it was, when `signal` aborts or
   * `chunks` throws (it rethrows what `chunks` threw). Optional: a driver without it cannot stream.
   */
  writeStream?(
    key: string,
    chunks: AsyncIterable<Uint8Array>,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<number>;
  read(key: string): Promise<Blob | undefined>;
  remove(key: string): Promise<void>;
  /**
   * A signed GET for the key, served with `contentDisposition`. When that is inline, the driver makes the link
   * inline only for a type `inlineType` allows. `now` is the Effect `Clock` in milliseconds, which a local driver dates the link from.
   */
  sign(
    key: string,
    expiresInMs: number,
    contentDisposition: string,
    now?: number,
  ): Promise<string>;
}

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
/** Images but SVG, PDF, plain text, audio and video: nothing a browser runs as a page. */
const INLINE_SAFE =
  /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|(audio|video)\/[a-z0-9][a-z0-9!#$&^_.-]*)$/;

/**
 * The media type of a Content-Type value, in lowercase and without parameters, or `undefined` when it is not one
 * `type/subtype`. A value with a comma is refused: a browser takes the last type of a list.
 */
export function mediaType(value: string): string | undefined {
  if (value.includes(",")) return undefined;
  const type = value.split(";", 1)[0]!.trim().toLowerCase();
  return MEDIA_TYPE.test(type) ? type : undefined;
}

/** The type of `value` when a browser may show a file of it inline, and `undefined` when it must download it. */
export function inlineType(value: string): string | undefined {
  const type = mediaType(value);
  return type && INLINE_SAFE.test(type) ? type : undefined;
}
