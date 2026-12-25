import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Clock, Config, Effect, Stream } from "effect";
import { NotFound } from "./errors";
import { holdConfigs, configsOf, readSetting, type Setting } from "./config";
import { StorageError } from "./storage-errors";

/** What `put` returns: the id to keep, and what was stored. */
export interface StoredFile {
  id: string;
  size: number;
  contentType: string;
}

/** How a tenant's files are named: `"uuid"` (the default) takes only the ids `put` made; `"key"` takes any safe relative key. */
export interface FileIdOptions {
  /**
   * `"key"` lets an id be a key the caller chose, or one already in the bucket, relative to the tenant's folder:
   * `invoices/2024/a.pdf`. Brick refuses a key that is empty, starts or ends with `/`, has an empty, `.` or `..`
   * segment, a backslash or a control character, is not well-formed Unicode, or makes a full key over 1024 bytes.
   * The key stays under the tenant's folder, so another tenant's file is never reached.
   */
  ids?: "uuid" | "key";
}

/** The files of one tenant. Ids are the ones `put` returned, or, with `ids: "key"`, safe relative keys; nothing takes a path or a URL. */
export interface ScopedFiles {
  /**
   * Stores the file under a new id Brick generates, or under `id`: a UUID, or with `in(tenant, { ids: "key" })` a safe
   * key. An existing file with that id is replaced. `contentType` defaults to the file's own type.
   */
  put(
    file: Blob,
    options?: { contentType?: string; id?: string },
  ): Effect.Effect<StoredFile, StorageError>;
  /**
   * Stores the bytes of a stream without holding them all: the S3 driver uploads in parts of 8 MiB, at most three
   * at a time, and the local driver writes to disk as the bytes arrive. Memory stays bounded for a body of any size.
   * `maxBytes` is required: the most the stream may hold. A longer stream fails with `StorageError` and nothing is stored.
   * `contentType` defaults to `application/octet-stream`. Takes `id` as `put` does.
   * A failure of the stream or of the storage, or an interruption, aborts the upload and leaves no partial file,
   * and a file already at that id stays as it was. A stream failure fails the effect with that failure. An
   * interrupted effect ends once the upload is aborted, so a retry never overlaps it.
   */
  putStream<E>(
    stream: Stream.Stream<Uint8Array, E>,
    options: { maxBytes: number; contentType?: string; id?: string },
  ): Effect.Effect<StoredFile, StorageError | E>;
  /**
   * A short-lived signed link to the file. `expiresInMs` defaults to 5 minutes. It downloads the file as an
   * attachment; `disposition: "inline"` lets the browser show it, as a PDF or an image. `download` names the file.
   * Inline is allowed only for PNG, JPEG, GIF, WebP and AVIF images, PDF, plain text, audio and video, judged by the
   * stored type; any other file is an attachment even when inline is asked for, as a page would run on the link's origin.
   * On S3 an inline link costs one `HEAD` request to read the stored type.
   * Fails with `NotFound` (404) for an id that is not valid; it does not check that the file is stored.
   */
  url(
    id: string,
    options?: {
      expiresInMs?: number;
      download?: string;
      disposition?: "attachment" | "inline";
    },
  ): Effect.Effect<string, StorageError | NotFound>;
  /** The file, or `undefined` when this tenant has none with that id. */
  get(id: string): Effect.Effect<Blob | undefined, StorageError>;
  /** Removes the file; does nothing when this tenant has none with that id. */
  delete(id: string): Effect.Effect<void, StorageError>;
}

/**
 * The handle of a file storage. Files are kept per tenant: name the tenant with
 * `in(tenant)`. Provide the handle from the app's `layer` as a service, and
 * pass it to `Brick.App({ files })` to have the app serve its local links.
 */
export interface FileStorage {
  readonly kind: "file";
  /** The files of one tenant. */
  in(tenant: string, options?: FileIdOptions): ScopedFiles;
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
  write(key: string, file: Blob, contentType: string): Promise<void>;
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

/**
 * Options of the `s3()` storage driver. Settings left out come from Bun's `S3_*` and `AWS_*` environment variables.
 * The bucket, the credentials, the region and the endpoint also take an Effect `Config`, read from the running app's
 * `ConfigProvider` and checked when the app starts.
 */
export interface S3StorageOptions {
  bucket?: Setting;
  /** Put in front of every key, such as `"files/"`. */
  prefix?: string;
  /** A directory: store files there instead of S3, for local development and tests. */
  local?: string;
  /**
   * In local mode, the app's public origin, such as `"https://api.example.com"`:
   * links are absolute on it. Only its origin is used. Left out, a link is a path.
   */
  publicUrl?: string;
  accessKeyId?: Setting;
  secretAccessKey?: Setting;
  sessionToken?: Setting;
  region?: Setting;
  /** An S3-compatible endpoint, such as R2 or MinIO. */
  endpoint?: Setting;
}

const DEFAULT_EXPIRY_MS = 5 * 60_000;
/** The longest a link may last: S3 refuses a presigned URL valid for longer. */
const MAX_EXPIRY_MS = 7 * 24 * 60 * 60_000;
const S3_READ_IDLE_TIMEOUT_MS = 30_000;
/** A streamed S3 upload sends parts of this size, at most `S3_QUEUE_SIZE` at a time, so it holds about 24 MiB: S3 allows 10,000 parts, so a body up to 80 GB. */
export const S3_PART_SIZE = 8 * 1024 * 1024;
const S3_QUEUE_SIZE = 3;
const S3_PART_RETRIES = 3;
/** Most S3 accepts for a key. */
const MAX_KEY_BYTES = 1024;
export const LOCAL_FILES_ROUTE = "/_brick/files";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function tenantKey(tenant: unknown, local = false): string {
  if (
    typeof tenant !== "string" ||
    !tenant ||
    tenant === "." ||
    tenant === ".." ||
    !tenant.isWellFormed()
  )
    throw new Error(
      `File storage: the tenant must be a non-empty, well-formed string other than "." and "..", got ${JSON.stringify(tenant)}`,
    );
  return local ? sha256(tenant) : encodeURIComponent(tenant);
}

function contentDisposition(
  kind: unknown,
  download: string | undefined,
): string {
  if (kind !== "attachment" && kind !== "inline")
    throw new Error(
      `File storage: disposition must be "attachment" or "inline", got ${JSON.stringify(kind)}`,
    );
  if (!download) return kind;
  const ascii = download.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(download)}`;
}

/** A key a caller chose, relative to a tenant's folder: it cannot leave the folder, or reach a driver's own files. */
function relativeKey(id: unknown, local: boolean): string | undefined {
  if (typeof id !== "string" || !id.isWellFormed()) return undefined;
  if (/[\\\p{Cc}]/u.test(id)) return undefined;
  const parts = id.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    return undefined;
  if (!local) return id;
  // The local driver keeps a file's type, and a draft, in neighbours of its path. No segment may end like one, in
  // any case (a folder `y.type` would block the file `y`), or in a dot or space (Windows drops them), or be so long that
  // a neighbour's name, up to 23 bytes more, passes the 255 a file name may have.
  return parts.some(
    (part) =>
      /(\.(type|part)|[. ])$/i.test(part) || Buffer.byteLength(part) > 200,
  )
    ? undefined
    : id;
}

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

/** The error of a stream the caller gave, kept apart from the storage's own. */
class SourceFailure {
  constructor(readonly cause: unknown) {}
}

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
/** Images but SVG, PDF, plain text, audio and video: nothing a browser runs as a page. */
const INLINE_SAFE =
  /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|(audio|video)\/[a-z0-9][a-z0-9!#$&^_.-]*)$/;

/**
 * The media type of a Content-Type value, in lowercase and without parameters, or `undefined` when it is not one
 * `type/subtype`. A value with a comma is refused: a browser takes the last type of a list.
 */
function mediaType(value: string): string | undefined {
  if (value.includes(",")) return undefined;
  const type = value.split(";", 1)[0]!.trim().toLowerCase();
  return MEDIA_TYPE.test(type) ? type : undefined;
}

/** The type of `value` when a browser may show a file of it inline, and `undefined` when it must download it. */
export function inlineType(value: string): string | undefined {
  const type = mediaType(value);
  return type && INLINE_SAFE.test(type) ? type : undefined;
}

/** What the stored type of a file is made of: trimmed, lowercase as a Blob keeps it, and `application/octet-stream` for a value that is not one type. */
const normalType = (given: string) =>
  mediaType(given)
    ? new Blob([], { type: given.trim().toLowerCase() }).type ||
      "application/octet-stream"
    : "application/octet-stream";

/** The driver to call for each driver that a `Config` sets up: made once its settings are read, one per set of values. */
const resolved = new WeakMap<object, Effect.Effect<FileDriver>>();
const settled = (driver: FileDriver) =>
  resolved.get(driver) ?? Effect.succeed(driver);

const attempt = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      new StorageError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });

export function scoped(
  given: FileDriver,
  tenant: string,
  ids: "uuid" | "key",
): ScopedFiles {
  const folder = () => `${given.prefix}${tenantKey(tenant, !!given.local)}/`;
  const keyOf = (id: unknown) => {
    const name =
      ids === "key"
        ? relativeKey(id, !!given.local)
        : typeof id === "string" && UUID.test(id)
          ? id
          : undefined;
    const key = name && folder() + name;
    // The UUID ids of 0.17.0 were never measured, and still are not: only a chosen key can pass the limit.
    return key && (ids === "uuid" || Buffer.byteLength(key) <= MAX_KEY_BYTES)
      ? key
      : undefined;
  };
  const invalid = (id: unknown) =>
    new StorageError({
      message: `File storage: ${JSON.stringify(id)} is not a valid file id`,
    });
  const sign = (
    key: string,
    options: {
      expiresInMs?: number;
      download?: string;
      disposition?: "attachment" | "inline";
    },
  ) =>
    Effect.flatMap(
      Effect.all([settled(given), Clock.currentTimeMillis]),
      ([driver, now]) =>
        attempt(async () => {
          const expiresInMs = options.expiresInMs ?? DEFAULT_EXPIRY_MS;
          if (!Number.isSafeInteger(expiresInMs) || expiresInMs <= 0)
            throw new Error(
              `File storage: expiresInMs must be a positive integer, got ${expiresInMs}`,
            );
          if (expiresInMs > MAX_EXPIRY_MS)
            throw new Error(
              `File storage: expiresInMs must be at most 7 days (${MAX_EXPIRY_MS}), got ${expiresInMs}`,
            );
          return driver.sign(
            key,
            expiresInMs,
            contentDisposition(
              options.disposition ?? "attachment",
              options.download,
            ),
            now,
          );
        }),
    );
  return Object.freeze({
    put: (file: Blob, options?: { contentType?: string; id?: string }) =>
      Effect.flatMap(settled(given), (driver) =>
        attempt(async () => {
          if (!(file instanceof Blob))
            throw new TypeError("File storage: put needs a Blob or a File");
          const id = options?.id ?? crypto.randomUUID();
          const key = keyOf(id);
          if (!key) throw invalid(id);
          const contentType = normalType(options?.contentType || file.type);
          await driver.write(key, file, contentType);
          return { id, size: file.size, contentType };
        }),
      ),
    putStream: <E>(
      stream: Stream.Stream<Uint8Array, E>,
      options: { maxBytes: number; contentType?: string; id?: string },
    ) =>
      Effect.flatMap(
        Effect.all([settled(given), Effect.context<never>()]),
        ([driver, context]) =>
          // Uninterruptible, but for the wait: an interrupted effect aborts the upload, and ends only when the driver has
          // stopped, so a retry on the same id never overlaps the attempt it replaces.
          Effect.uninterruptibleMask((restore) =>
            Effect.suspend(() => {
              const controller = new AbortController();
              const done = (async () => {
                const maxBytes = options?.maxBytes as number;
                if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
                  throw new Error(
                    `File storage: putStream needs maxBytes, a positive integer, got ${maxBytes}`,
                  );
                if (!driver.writeStream)
                  throw new Error(
                    "File storage: this driver cannot stream a write",
                  );
                const id = options.id ?? crypto.randomUUID();
                const key = keyOf(id);
                if (!key) throw invalid(id);
                const contentType = normalType(options.contentType ?? "");
                let received = 0;
                const size = await driver.writeStream(
                  key,
                  // Runs in the caller's fiber context: its spans, log annotations and `Clock`.
                  Stream.toAsyncIterableWith(
                    stream.pipe(
                      Stream.mapError((cause) => new SourceFailure(cause)),
                      Stream.mapEffect((chunk) =>
                        (received += chunk.byteLength) > maxBytes
                          ? Effect.fail(
                              new StorageError({
                                message: `File storage: the stream is longer than maxBytes (${maxBytes} bytes)`,
                              }),
                            )
                          : Effect.succeed(chunk),
                      ),
                    ),
                    context,
                  ),
                  contentType,
                  controller.signal,
                );
                return { id, size, contentType };
              })();
              done.catch(() => {});
              return restore(
                Effect.tryPromise({
                  try: () => done,
                  catch: (error): StorageError | E =>
                    error instanceof SourceFailure
                      ? (error.cause as E)
                      : error instanceof StorageError
                        ? error
                        : new StorageError({
                            message:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }),
                }),
              ).pipe(
                Effect.onInterrupt(() =>
                  Effect.promise(async () => {
                    controller.abort();
                    await done.catch(() => {});
                  }),
                ),
              );
            }),
          ),
      ),
    url: (
      id: string,
      options: {
        expiresInMs?: number;
        download?: string;
        disposition?: "attachment" | "inline";
      } = {},
    ) => {
      const key = keyOf(id);
      return key
        ? sign(key, options)
        : Effect.fail(
            new NotFound({ message: `${JSON.stringify(id)} is not a file id` }),
          );
    },
    get: (id: string) =>
      Effect.flatMap(settled(given), (driver) =>
        attempt(async () => {
          const key = keyOf(id);
          return key ? driver.read(key) : undefined;
        }),
      ),
    delete: (id: string) =>
      Effect.flatMap(settled(given), (driver) =>
        attempt(async () => {
          const key = keyOf(id);
          if (key) await driver.remove(key);
        }),
      ),
  });
}

/** The driver behind each handle `fileStorage` made. Global, so a second copy of this package finds them. */
const drivers: WeakMap<object, FileDriver> = ((globalThis as any)[
  Symbol.for("brickkit.core.storage.files")
] ??= new WeakMap());

/** How `in(tenant, options)` names files. Throws for a tenant or an option that is not valid. */
export function idsOf(tenant: string, options?: FileIdOptions): "uuid" | "key" {
  tenantKey(tenant);
  const ids = options?.ids ?? "uuid";
  if (ids !== "uuid" && ids !== "key")
    throw new Error(
      `File storage: ids must be "uuid" or "key", got ${JSON.stringify(ids)}`,
    );
  return ids;
}

/** Notes the driver of a handle, for `localFileDirs` and the config check at start. */
export function holdDriver<T extends object>(handle: T, driver: FileDriver): T {
  drivers.set(handle, driver);
  return holdConfigs(handle, configsOf(driver));
}

export const fileStorage = (driver: FileDriver): FileStorage =>
  holdDriver(
    Object.freeze({
      kind: "file",
      in: (tenant: string, options?: FileIdOptions) =>
        scoped(driver, tenant, idsOf(tenant, options)),
    }),
    driver,
  );

const warned = new WeakSet<FileDriver>();

/**
 * The directories the app serves signed links from: those of the file storages
 * it was given (`Brick.App({ files })`), and no others. Checks each driver, and
 * warns once about a local one in production.
 */
export function localFileDirs(storages: readonly object[]): Set<string> {
  const dirs = new Set<string>();
  for (const storage of storages) {
    const driver = drivers.get(storage);
    if (!driver)
      throw new Error(
        "Brick.App({ files }) takes file storages made with Brick.Storage({ driver: s3() })",
      );
    driver.check?.();
    if (!driver.local) continue;
    dirs.add(driver.local);
    if (process.env.NODE_ENV === "production" && !warned.has(driver)) {
      warned.add(driver);
      console.warn(
        `[Brick-TS] A file storage stores files in the local directory ${driver.local} while NODE_ENV is production. Set local only for development and tests.`,
      );
    }
  }
  return dirs;
}

/**
 * File storage in S3 or an S3-compatible store (R2, MinIO), through Bun's
 * built-in client. Nothing connects or reads credentials until the first call.
 * With `local`, files are written under that directory instead.
 *
 * @param options - `bucket`, `prefix`, `local`, `publicUrl`, and the credentials and
 * `endpoint` Bun's client takes, each a string or a `Config`; left out,
 * Bun's `S3_*` and `AWS_*` environment variables apply.
 */
export function s3(options: S3StorageOptions = {}): FileDriver {
  const prefix = options.prefix ?? "";
  if (
    prefix.startsWith("/") ||
    prefix.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error(
      `s3(): prefix must not start with "/" or hold "." or ".." segments, got ${JSON.stringify(prefix)}`,
    );
  if (options.local !== undefined)
    return localDriver(
      resolve(options.local),
      prefix,
      options.publicUrl === undefined ? "" : originOf(options.publicUrl),
    );
  if (SETTINGS.some((name) => Config.isConfig(options[name])))
    return configured(options);
  let client: Bun.S3Client | undefined;
  // Read here, not at import; passed to the client, which reads the environment only at process start.
  const bucket = () =>
    (options.bucket as string) ||
    process.env.S3_BUCKET ||
    process.env.AWS_BUCKET;
  // Without a bucket, Bun's client would take the key's first segment, the tenant, for one.
  const check = () => {
    if (!bucket())
      throw new Error(
        "s3(): no bucket. Pass bucket, set S3_BUCKET or AWS_BUCKET, or set local for a directory.",
      );
  };
  const open = () => {
    if (client) return client;
    check();
    const settings: Record<string, string> = {};
    for (const name of SETTINGS)
      if (options[name] !== undefined) settings[name] = options[name] as string;
    settings.bucket = bucket()!;
    return (client = new Bun.S3Client(settings));
  };
  const presign = (
    key: string,
    expiresInMs: number,
    contentDisposition?: string,
    type?: string,
  ) =>
    open().presign(key, {
      method: "GET",
      expiresIn: Math.ceil(expiresInMs / 1000),
      ...(contentDisposition && { contentDisposition }),
      ...(type && { type }),
    });
  const rethrowWithoutUrl = async <T>(
    operation: string,
    run: () => Promise<T>,
  ) => {
    try {
      return await run();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw new Error(
        `File storage: S3 failed ${operation} a file${typeof code === "string" ? ` (${code})` : ""}`,
      );
    }
  };
  return {
    kind: "file",
    prefix,
    check,
    write: async (key, file, contentType) => {
      const client = open();
      await rethrowWithoutUrl("writing", () =>
        client.write(key, file, { type: contentType }),
      );
    },
    writeStream: async (key, chunks, contentType, signal) => {
      const client = open();
      const source = abortable(chunks, signal);
      let failure: { error: unknown } | undefined;
      // Bun reads the body as it needs it, so memory stays bounded. A stream that errors makes Bun abort the multipart
      // upload and leave the object that was there; nothing completes a half upload.
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            signal?.addEventListener(
              "abort",
              () => {
                failure ??= { error: signal.reason };
                controller.error(signal.reason);
              },
              { once: true },
            );
          },
          async pull(controller) {
            try {
              const next = await source.next();
              if (next.done) controller.close();
              else controller.enqueue(next.value);
            } catch (error) {
              failure ??= { error };
              throw error;
            }
          },
          cancel: () => void source.return(undefined).catch(() => {}),
        },
        { highWaterMark: 0 },
      );
      try {
        return await client.write(key, new Response(body), {
          type: contentType,
          partSize: S3_PART_SIZE,
          queueSize: S3_QUEUE_SIZE,
          retry: S3_PART_RETRIES,
        });
      } catch (error) {
        if (failure) throw failure.error;
        return rethrowWithoutUrl("writing", () => Promise.reject(error));
      }
    },
    read: async (key) => {
      const url = presign(key, 60_000);
      const stalled = new AbortController();
      let idle: ReturnType<typeof setTimeout> | undefined;
      const stillMoving = () => {
        clearTimeout(idle);
        idle = setTimeout(() => stalled.abort(), S3_READ_IDLE_TIMEOUT_MS);
      };
      stillMoving();
      try {
        const response = await rethrowWithoutUrl("reading", () =>
          fetch(url, { signal: stalled.signal }),
        );
        if (response.status === 404) return undefined;
        if (!response.ok)
          throw new Error(
            `File storage: S3 answered ${response.status} reading a file`,
          );
        return await rethrowWithoutUrl("reading", async () => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of response.body ?? []) {
            stillMoving();
            chunks.push(chunk);
          }
          return new Blob(chunks as BlobPart[], {
            type: response.headers.get("content-type") ?? "",
          });
        });
      } finally {
        clearTimeout(idle);
      }
    },
    remove: async (key) => {
      const client = open();
      await rethrowWithoutUrl("deleting", () => client.delete(key));
    },
    sign: async (key, expiresInMs, contentDisposition) => {
      if (!contentDisposition.startsWith("inline"))
        return presign(key, expiresInMs, contentDisposition);
      // Inline is for a stored type that is safe to show, and S3 serves the type the link names, so a client's file
      // named x.html cannot show as a page on the bucket's origin.
      const stored = await rethrowWithoutUrl("checking", () =>
        open()
          .stat(key)
          .then(
            (stat) => stat.type,
            (error) => {
              if (["NoSuchKey", "NotFound"].includes(error?.code)) return "";
              throw error;
            },
          ),
      );
      const type = inlineType(stored);
      return type
        ? presign(key, expiresInMs, contentDisposition, type)
        : presign(
            key,
            expiresInMs,
            contentDisposition.replace(/^inline/, "attachment"),
          );
    },
  };
}

/** The settings of `s3()` that take a `Config`. */
const SETTINGS = [
  "bucket",
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
  "region",
  "endpoint",
] as const;

/** `s3()` with a `Config` among its settings. Called by itself, outside an app, it reads the environment. */
function configured(options: S3StorageOptions): FileDriver {
  const made = new Map<string, FileDriver>();
  const settle = Effect.gen(function* () {
    const settings: Record<string, string> = {};
    for (const name of SETTINGS)
      if (options[name] !== undefined)
        settings[name] = yield* readSetting(options[name]);
    const key = JSON.stringify(settings);
    const driver = made.get(key) ?? s3({ ...options, ...settings });
    made.set(key, driver);
    return driver;
  }).pipe(Effect.orDie);
  const now = () => Effect.runPromise(settle);
  const driver: FileDriver = {
    kind: "file",
    prefix: options.prefix ?? "",
    // A bucket in a `Config` is checked with the rest of the config, at start.
    ...(!Config.isConfig(options.bucket) && {
      check: s3({ bucket: options.bucket }).check!,
    }),
    write: async (...args) => (await now()).write(...args),
    writeStream: async (...args) => (await now()).writeStream!(...args),
    read: async (...args) => (await now()).read(...args),
    remove: async (...args) => (await now()).remove(...args),
    sign: async (...args) => (await now()).sign(...args),
  };
  resolved.set(driver, settle);
  return holdConfigs(
    driver,
    SETTINGS.map((name) => options[name]),
  );
}

function originOf(publicUrl: string): string {
  const url = URL.parse(publicUrl);
  if (url?.protocol !== "http:" && url?.protocol !== "https:")
    throw new Error(
      `s3(): publicUrl must be an http or https URL, got ${JSON.stringify(publicUrl)}`,
    );
  return url.origin;
}

const LINK_KEY_FILE = ".brick-link-key";
const LINK_KEY_BYTES = 32;

const GIT_IGNORE = ".gitignore";

/**
 * Makes `folder`, in the local directory. A directory Brick made holds only uploads and the link key, so git ignores
 * it all. Best effort: files work without the `.gitignore`.
 */
async function makeFolder(dir: string, folder: string): Promise<void> {
  const made = await mkdir(folder, { recursive: true });
  if (!made || !`${dir}${sep}`.startsWith(`${made}${sep}`)) return;
  // Renamed into place, over the key-only one that `linkKey` may be writing at the same time.
  const draft = join(dir, `${GIT_IGNORE}.${randomBytes(6).toString("hex")}`);
  await writeFile(draft, "*\n")
    .then(() => rename(draft, join(dir, GIT_IGNORE)))
    .catch(() => {});
}

/** The key in `path`, or `undefined` when there is none. Refuses any other length: an empty key would let anyone sign. */
async function readLinkKey(path: string): Promise<Buffer | undefined> {
  const key = await readFile(path).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (key && key.length !== LINK_KEY_BYTES)
    throw new Error(
      `File storage: ${path} holds ${key.length} bytes, not ${LINK_KEY_BYTES}. Restore it from a backup, or delete it to make a new key; links made with the old one then stop working.`,
    );
  return key;
}

async function makeLinkKey(path: string): Promise<Buffer> {
  // Written whole and synced, then linked into place: a second process reads the first one's key, never half of it.
  const draft = `${path}.${randomBytes(8).toString("hex")}`;
  const key = randomBytes(LINK_KEY_BYTES);
  try {
    const handle = await open(draft, "wx", 0o600);
    try {
      await handle.writeFile(key);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(draft, path).catch(async (error) => {
      if (error.code === "EEXIST") return;
      // No hard links (FAT): create it in place; the first writer wins.
      await writeFile(path, key, { flag: "wx", mode: 0o600 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    });
  } finally {
    await rm(draft, { force: true });
  }
  const winner = await readLinkKey(path);
  if (!winner)
    throw new Error(
      `File storage: ${path} was removed while it was being made`,
    );
  return winner;
}

const linkKeys = new Map<string, Promise<Buffer>>();
/** The key that signs a directory's links. Kept in the directory, so links outlive a restart; who reads it can read the files already. */
function linkKey(dir: string): Promise<Buffer> {
  let key = linkKeys.get(dir);
  if (!key) {
    const path = join(dir, LINK_KEY_FILE);
    key = (async () => {
      await makeFolder(dir, dir);
      // A directory the app made may hold files it commits: ignore only the key, unless it has a `.gitignore`.
      await writeFile(join(dir, GIT_IGNORE), `${LINK_KEY_FILE}*\n`, {
        flag: "wx",
      }).catch(() => {});
      return (await readLinkKey(path)) ?? (await makeLinkKey(path));
    })();
    linkKeys.set(dir, key);
    key.catch(() => linkKeys.delete(dir));
  }
  return key;
}
const mac = (key: Buffer, payload: string) =>
  createHmac("sha256", key).update(payload).digest();

interface LinkClaims {
  dirDigest: string;
  key: string;
  expiresAt: number;
  disposition: string;
}

/** Signs a link to a file under `dir`, whose digest is `claims.dirDigest`. */
export async function signFileLink(
  dir: string,
  claims: LinkClaims,
): Promise<string> {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${mac(await linkKey(dir), payload).toString("base64url")}`;
}

async function verifyFileLink(
  token: string | null,
  byDigest: ReadonlyMap<string, string>,
  now: number,
): Promise<{ claims: LinkClaims; dir: string } | undefined> {
  const dot = token?.indexOf(".") ?? -1;
  if (!token || dot < 0) return undefined;
  const payload = token.slice(0, dot);
  let claims: LinkClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return undefined;
  }
  // Read before the MAC only to pick the directory whose key checks it.
  const dir =
    typeof claims?.dirDigest === "string"
      ? byDigest.get(claims.dirDigest)
      : undefined;
  if (!dir) return undefined;
  // Never makes the key: without one, no link is valid, and a GET writes nothing.
  const key =
    (await linkKeys.get(dir)) ?? (await readLinkKey(join(dir, LINK_KEY_FILE)));
  if (!key) return undefined;
  const given = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = mac(key, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return undefined;
  return typeof claims.expiresAt === "number" && claims.expiresAt > now
    ? { claims, dir }
    : undefined;
}

/** Errors that mean a path names no file: it is missing, below a file, or too long to exist. */
const NO_SUCH_FILE = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];

async function localPath(
  dir: string,
  key: string,
): Promise<string | undefined> {
  const folder = relative(dir, dirname(join(dir, key)));
  if (folder.split(sep).includes("..")) return undefined;
  try {
    const [root, real] = await Promise.all([
      realpath(dir),
      realpath(join(dir, folder)),
    ]);
    return real === join(root, folder) ? join(real, basename(key)) : undefined;
  } catch (error) {
    if (NO_SUCH_FILE.includes((error as { code?: string }).code!))
      return undefined;
    throw error;
  }
}

const isFile = (path: string) =>
  lstat(path).then(
    (stat) => stat.isFile(),
    (error) => {
      if (NO_SUCH_FILE.includes(error.code)) return false;
      throw error;
    },
  );

async function readLocal(dir: string, key: string): Promise<Blob | undefined> {
  const path = await localPath(dir, key);
  if (!path || !(await isFile(path)) || !(await isFile(`${path}.type`)))
    return undefined;
  const type = await readFile(`${path}.type`, "utf8");
  return new Blob([await readFile(path)], { type });
}

const outsideDir = () =>
  new Error(
    "File storage: the file's folder is not inside the local directory; refusing to follow a symlink",
  );

function localDriver(dir: string, prefix: string, origin: string): FileDriver {
  return {
    kind: "file",
    prefix,
    local: dir,
    write: async (key, file, contentType) => {
      await makeFolder(dir, dirname(join(dir, key)));
      const path = await localPath(dir, key);
      if (!path) throw outsideDir();
      await Bun.write(`${path}.type`, contentType);
      await Bun.write(path, file);
    },
    writeStream: async (key, chunks, contentType, signal) => {
      await makeFolder(dir, dirname(join(dir, key)));
      const path = await localPath(dir, key);
      if (!path) throw outsideDir();
      // Written beside the file and renamed into place, so a failure leaves the old file, or none, and no half of a new one.
      // The type is written before any rename, so a full disk is found while the old file is whole.
      const draft = `${path}.${randomBytes(6).toString("hex")}.part`;
      const typeDraft = `${path}.type.${randomBytes(6).toString("hex")}.part`;
      let size = 0;
      try {
        await Bun.write(draft, "");
        const sink = Bun.file(draft).writer();
        try {
          for await (const chunk of abortable(chunks, signal)) {
            size += chunk.byteLength;
            sink.write(chunk);
            // Waits for the disk: this is what keeps memory bounded.
            await sink.flush();
          }
        } finally {
          await sink.end();
        }
        await Bun.write(typeDraft, contentType);
        await rename(draft, path);
        await rename(typeDraft, `${path}.type`);
        return size;
      } catch (error) {
        await rm(draft, { force: true });
        await rm(typeDraft, { force: true });
        throw error;
      }
    },
    read: (key) => readLocal(dir, key),
    remove: async (key) => {
      const path = await localPath(dir, key);
      if (!path) return;
      await rm(path, { force: true });
      await rm(`${path}.type`, { force: true });
    },
    sign: async (key, expiresInMs, contentDisposition, now = Date.now()) =>
      `${origin}${LOCAL_FILES_ROUTE}?token=${await signFileLink(dir, { dirDigest: sha256(dir), key, expiresAt: now + expiresInMs, disposition: contentDisposition })}`,
  };
}

/** Answers `/_brick/files?token=…`: a signed link the local driver made, until it expires. */
export function localFilesRoute(dirs: ReadonlySet<string>) {
  const byDigest = new Map([...dirs].map((dir) => [sha256(dir), dir]));
  return async (
    request: Request,
    /** The Effect `Clock` in milliseconds. */
    now = Date.now(),
  ): Promise<Response> => {
    const verified = await verifyFileLink(
      new URL(request.url).searchParams.get("token"),
      byDigest,
      now,
    );
    if (!verified)
      return new Response("Invalid or expired link", { status: 403 });
    const { claims, dir } = verified;
    const file = await readLocal(dir, claims.key);
    if (!file) return new Response("Not found", { status: 404 });
    // Inline only for a type that cannot run on the app's origin; anything else is downloaded.
    const disposition = inlineType(file.type)
      ? claims.disposition
      : claims.disposition.replace(/^inline/, "attachment");
    return new Response(file, {
      headers: {
        "content-type": file.type,
        "content-disposition": disposition,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  };
}
