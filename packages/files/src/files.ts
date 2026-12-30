import type { StorageError } from "@brickkit/core";
import {
  type FileDriver,
  type FilesIn,
  type HostedFiles,
  USED_PART,
} from "@brickkit/core/part";
import { Context, Effect } from "effect";
import type { Stream } from "effect";
import {
  idsOf,
  scoped,
  type FileIdOptions,
  type ScopedFiles,
  type StoredFile,
} from "./file-storage";
import { FILES_PART } from "./part";

type Placed<F, R> = F extends (
  ...args: infer A
) => Effect.Effect<infer T, infer E>
  ? (...args: A) => Effect.Effect<T, E, R>
  : never;

/** `ScopedFiles` of files that the app names: a call needs their driver. */
export interface NamedFiles<R> {
  readonly put: Placed<ScopedFiles["put"], R>;
  /** As `ScopedFiles.putStream`. */
  putStream<E>(
    stream: Stream.Stream<Uint8Array, E>,
    options: { maxBytes: number; contentType?: string; id?: string },
  ): Effect.Effect<StoredFile, StorageError | E, R>;
  readonly url: Placed<ScopedFiles["url"], R>;
  readonly get: Placed<ScopedFiles["get"], R>;
  readonly delete: Placed<ScopedFiles["delete"], R>;
}

/**
 * What `files` returns: the context key of its driver, with `in`. `THosted` is
 * what it needs of the host: nothing, or that driver.
 */
export interface Files<
  TName extends string,
  THosted = never,
> extends HostedFiles<TName> {
  readonly kind: "files";
  /** What it needs of the host. Only for the type. */
  readonly "~host"?: THosted;
  /** The files of one tenant. */
  in(tenant: string, options?: FileIdOptions): NamedFiles<FilesIn<TName>>;
}

export type AnyFiles = Files<any, any>;

/**
 * Name a place for files. A service lists the ones its handlers use:
 * `Brick.Service("orders", { uses: [receipts] })`, and an app that serves the
 * service has them.
 *
 * With a `driver` it works by itself, and serves the links of a local one.
 * Without one, the host of the app places it, as it does a database without a
 * URL: `Layer.succeed(receipts)(s3({ bucket: "receipts" }))`. The links of a
 * local driver that comes this way are not served: give that one to `files`.
 *
 * @param name - Tells the files of an app apart, and names what the host creates
 * for them. It is no part of a key in the bucket.
 * @example
 * export const receipts = files("receipts", { driver: s3({ bucket: "receipts" }) });
 * // in a handler of a service that lists it
 * const { id } = yield* receipts.in(orgId).put(pdf);
 */
export function files<const TName extends string>(
  name: TName,
): Files<TName, FilesIn<TName>>;
export function files<const TName extends string>(
  name: TName,
  options: { driver: FileDriver },
): Files<TName>;
export function files(
  name: string,
  options?: { driver: FileDriver },
): Files<string, any> {
  if (typeof name !== "string" || !name)
    throw new Error('files needs a name: files("receipts")');
  const driver = options?.driver;
  if (options && driver?.kind !== "file")
    throw new Error(`files("${name}") takes a file driver, such as s3()`);
  const key = Context.Service<FilesIn<string>, FileDriver>(
    `@brickkit/core/Files/${name}`,
  );
  const made = Object.assign(key, {
    kind: "files",
    driver,
    [USED_PART]: FILES_PART,
    in: (tenant: string, options?: FileIdOptions) => {
      const ids = idsOf(tenant, options);
      const call =
        (method: keyof ScopedFiles) =>
        (...args: unknown[]) =>
          Effect.flatMap(key, (given) =>
            (scoped(given, tenant, ids)[method] as (...a: unknown[]) => any)(
              ...args,
            ),
          );
      return {
        put: call("put"),
        putStream: call("putStream"),
        url: call("url"),
        get: call("get"),
        delete: call("delete"),
      } as NamedFiles<FilesIn<string>>;
    },
  });
  // A key is a function, whose own `name` cannot be assigned.
  return Object.defineProperty(made, "name", {
    value: name,
    enumerable: true,
  }) as unknown as Files<string, any>;
}
