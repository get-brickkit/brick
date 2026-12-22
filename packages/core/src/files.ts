import { Context, Effect } from "effect";
import type { Stream } from "effect";
import type { NotFound } from "./errors";
import {
  holdDriver,
  idsOf,
  scoped,
  type FileDriver,
  type FileIdOptions,
  type ScopedFiles,
  type StoredFile,
} from "./file-storage";
import type { StorageError } from "./storage-errors";

/** The driver of the files named `TName`: what a handler that uses them needs. */
export interface FilesIn<TName extends string> {
  readonly "~brick/files": TName;
}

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
  readonly url: (
    ...args: Parameters<ScopedFiles["url"]>
  ) => Effect.Effect<string, StorageError | NotFound, R>;
  readonly get: Placed<ScopedFiles["get"], R>;
  readonly delete: Placed<ScopedFiles["delete"], R>;
}

/** What `Brick.Files` returns. `THosted` is what it needs of the host: nothing, or its driver. */
export interface Files<TName extends string, THosted = never> {
  readonly kind: "files";
  readonly name: TName;
  /** What it needs of the host. Only for the type. */
  readonly "~host"?: THosted;
  /**
   * The key of its driver, which the host provides when it was made without one:
   * `Layer.succeed(receipts.Driver)(s3({ local: ".files" }))`.
   */
  readonly Driver: Context.Service<FilesIn<TName>, FileDriver>;
  /** Whether it was made with a driver, which the app then provides. */
  readonly driver: FileDriver | undefined;
  /** The files of one tenant. */
  in(tenant: string, options?: FileIdOptions): NamedFiles<FilesIn<TName>>;
}

export type AnyFiles = Files<any, any>;

/**
 * Name a place for files. A service lists the ones its handlers use:
 * `Brick.Service("orders", { files: [receipts] })`.
 *
 * With a `driver` it works by itself, and serves the links of a local one.
 * Without one, the host of the app places it, as it does a database without a URL.
 *
 * @param name - Tells the files of an app apart, and names what the host creates for them.
 * @example
 * export const receipts = Brick.Files("receipts");
 * // in a handler of a service that lists it
 * const { id } = yield* receipts.in(orgId).put(pdf);
 */
export function Files<const TName extends string>(
  name: TName,
): Files<TName, FilesIn<TName>>;
export function Files<const TName extends string>(
  name: TName,
  options: { driver: FileDriver },
): Files<TName>;
export function Files(
  name: string,
  options?: { driver: FileDriver },
): Files<string, any> {
  if (typeof name !== "string" || !name)
    throw new Error('Brick.Files needs a name: Brick.Files("receipts")');
  const driver = options?.driver;
  if (options && driver?.kind !== "file")
    throw new Error(`Brick.Files("${name}") takes a file driver, such as s3()`);
  const Driver = Context.Service<FilesIn<string>, FileDriver>(
    `@brickkit/core/Files/${name}`,
  );
  const files: Files<string, any> = Object.freeze({
    kind: "files",
    name,
    driver,
    Driver,
    in: (tenant: string, options?: FileIdOptions) => {
      const ids = idsOf(tenant, options);
      const call =
        (method: keyof ScopedFiles) =>
        (...args: unknown[]) =>
          Effect.flatMap(Driver, (given) =>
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
  return driver ? holdDriver(files, driver) : files;
}
