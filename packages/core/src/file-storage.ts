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
import { Clock, Effect, Stream } from "effect";
import { NotFound } from "./errors";
import { SecretRef } from "./secrets";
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
   * Stores the bytes of a stream without holding them all: the S3 driver uploads in parts of 8 MiB, at most four
   * at a time, and the local driver writes to disk as the bytes arrive. Memory stays bounded for a body of any size.
   * `contentType` defaults to `application/octet-stream`. Takes `id` as `put` does.
   * Interrupting the effect, or a failure of the stream or of the storage, leaves no partial file: the local driver
   * removes its draft, and a failed S3 upload is aborted. A stream failure fails the effect with that failure.
   * With the S3 driver, a stream that fails or an interruption also removes any file at that id, as the S3 client
   * completes an upload it ends.
   */
  putStream<E>(
    stream: Stream.Stream<Uint8Array, E>,
    options?: { contentType?: string; id?: string },
  ): Effect.Effect<StoredFile, StorageError | E>;
  /**
   * A short-lived signed link to the file. `expiresInMs` defaults to 5 minutes. It downloads the file as an
   * attachment; `disposition: "inline"` lets the browser show it, as a PDF or an image. `download` names the file.
   * Local links serve HTML, SVG, XML and JavaScript as attachments even when inline, as they would run on the app's origin.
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
 * pass it to `brick({ files })` to have the app serve its local links.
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
  /** Throws when the driver cannot work as configured; `brick()` calls it at startup. */
  check?(): void;
  write(key: string, file: Blob, contentType: string): Promise<void>;
  /**
   * Writes the chunks without holding them all, and returns their byte count. Takes the chunks as they come, so
   * memory stays bounded. Stops, and leaves no partial file, when `signal` aborts or `chunks` throws (it rethrows
   * what `chunks` threw). Optional: a driver without it cannot stream.
   */
  writeStream?(
    key: string,
    chunks: AsyncIterable<Uint8Array>,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<number>;
  read(key: string): Promise<Blob | undefined>;
  remove(key: string): Promise<void>;
  /** A signed GET for the key, served with `contentDisposition`. `now` is the Effect `Clock` in milliseconds, which a local driver dates the link from. */
  sign(
    key: string,
    expiresInMs: number,
    contentDisposition: string,
    now?: number,
  ): Promise<string>;
}

type Setting = string | SecretRef<string>;

/** Options of the `s3()` storage driver. Settings left out come from Bun's `S3_*` and `AWS_*` environment variables. */
export interface S3StorageOptions {
  bucket?: string;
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
/** A streamed S3 upload sends parts of this size, at most `S3_QUEUE_SIZE` at a time, so it holds about their product: S3 allows 10,000 parts, so a body up to 80 GB. */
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
  if (id.split("/").some((part) => !part || part === "." || part === ".."))
    return undefined;
  // The local driver keeps a file's type, and a draft, in neighbours of its path.
  if (local && /\.(type|part)$/.test(id)) return undefined;
  return id;
}

/** Stops iterating `source` when `signal` aborts, even while it waits for the next chunk. */
async function* abortable(
  source: AsyncIterable<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return;
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => {});
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // Not awaited: a source stuck on its next chunk would hold this up.
    void Promise.resolve(iterator.return?.()).catch(() => {});
  }
}

/** The error of a stream the caller gave, kept apart from the storage's own. */
class SourceFailure {
  constructor(readonly cause: unknown) {}
}

/** Normalised as a Blob does (it adds a charset only to a lowercase type), so `put` returns what `get` gives back. */
const normalType = (given: string) =>
  new Blob([], { type: given.toLowerCase() }).type ||
  "application/octet-stream";

const attempt = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      new StorageError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });

function scoped(
  driver: FileDriver,
  tenant: string,
  ids: "uuid" | "key",
): ScopedFiles {
  const folder = () => `${driver.prefix}${tenantKey(tenant, !!driver.local)}/`;
  const keyOf = (id: unknown) => {
    const name =
      ids === "key"
        ? relativeKey(id, !!driver.local)
        : typeof id === "string" && UUID.test(id)
          ? id
          : undefined;
    const key = name && folder() + name;
    return key && Buffer.byteLength(key) <= MAX_KEY_BYTES ? key : undefined;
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
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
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
    putStream: <E>(
      stream: Stream.Stream<Uint8Array, E>,
      options?: { contentType?: string; id?: string },
    ) =>
      Effect.tryPromise({
        try: async (signal) => {
          if (!driver.writeStream)
            throw new Error("File storage: this driver cannot stream a write");
          const id = options?.id ?? crypto.randomUUID();
          const key = keyOf(id);
          if (!key) throw invalid(id);
          const contentType = normalType(options?.contentType ?? "");
          const size = await driver.writeStream(
            key,
            Stream.toAsyncIterable(
              Stream.mapError(stream, (cause) => new SourceFailure(cause)),
            ),
            contentType,
            signal,
          );
          return { id, size, contentType };
        },
        catch: (error): StorageError | E =>
          error instanceof SourceFailure
            ? (error.cause as E)
            : error instanceof StorageError
              ? error
              : new StorageError({
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
      }),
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
      attempt(async () => {
        const key = keyOf(id);
        return key ? driver.read(key) : undefined;
      }),
    delete: (id: string) =>
      attempt(async () => {
        const key = keyOf(id);
        if (key) await driver.remove(key);
      }),
  });
}

/** The driver behind each handle `fileStorage` made. Global, so a second copy of this package finds them. */
const drivers: WeakMap<object, FileDriver> = ((globalThis as any)[
  Symbol.for("brickkit.core.storage.files")
] ??= new WeakMap());

export function fileStorage(driver: FileDriver): FileStorage {
  const handle: FileStorage = Object.freeze({
    kind: "file",
    in: (tenant: string, options?: FileIdOptions) => {
      tenantKey(tenant);
      const ids = options?.ids ?? "uuid";
      if (ids !== "uuid" && ids !== "key")
        throw new Error(
          `File storage: ids must be "uuid" or "key", got ${JSON.stringify(ids)}`,
        );
      return scoped(driver, tenant, ids);
    },
  });
  drivers.set(handle, driver);
  return handle;
}

const warned = new WeakSet<FileDriver>();

/**
 * The directories the app serves signed links from: those of the file storages
 * it was given (`brick({ files })`), and no others. Checks each driver, and
 * warns once about a local one in production.
 */
export function localFileDirs(storages: readonly FileStorage[]): Set<string> {
  const dirs = new Set<string>();
  for (const storage of storages) {
    const driver = drivers.get(storage);
    if (!driver)
      throw new Error(
        "brick({ files }) takes file storages made with defineStorage({ driver: s3() })",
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
 * `endpoint` Bun's client takes, each a string or a `SecretRef`; left out,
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
  let client: Bun.S3Client | undefined;
  // Read here, not at import; passed to the client, which reads the environment only at process start.
  const bucket = () =>
    options.bucket || process.env.S3_BUCKET || process.env.AWS_BUCKET;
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
    const settings: Record<string, string> = { bucket: bucket()! };
    for (const name of [
      "accessKeyId",
      "secretAccessKey",
      "sessionToken",
      "region",
      "endpoint",
    ] as const) {
      const value = options[name];
      if (value !== undefined)
        settings[name] = value instanceof SecretRef ? value.require() : value;
    }
    return (client = new Bun.S3Client(settings));
  };
  const presign = (
    key: string,
    expiresInMs: number,
    contentDisposition?: string,
  ) =>
    open().presign(key, {
      method: "GET",
      expiresIn: Math.ceil(expiresInMs / 1000),
      ...(contentDisposition && { contentDisposition }),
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
      // Bun sends a part once it holds `partSize` bytes, and aborts the upload by itself when a part fails for good.
      const writer = client.file(key).writer({
        type: contentType,
        partSize: S3_PART_SIZE,
        queueSize: S3_QUEUE_SIZE,
        retry: S3_PART_RETRIES,
      });
      let size = 0;
      let uploadFailed = false;
      const upload = async <T>(run: () => T | Promise<T>) => {
        try {
          return await run();
        } catch (error) {
          uploadFailed = true;
          throw error;
        }
      };
      try {
        for await (const chunk of abortable(chunks, signal)) {
          size += chunk.byteLength;
          await upload(() => writer.write(chunk));
          // Waits until a part has room: this is what keeps memory bounded.
          await upload(() => writer.flush());
        }
        await upload(() => writer.end());
        return size;
      } catch (error) {
        if (!uploadFailed) {
          // The source failed or the caller gave up. `end(error)` still completes the upload, so remove what it made.
          await Promise.resolve(writer.end(error as Error)).catch(() => {});
          await client.delete(key).catch(() => {});
          throw error;
        }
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
    sign: async (key, expiresInMs, contentDisposition) =>
      presign(key, expiresInMs, contentDisposition),
  };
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
      await mkdir(dir, { recursive: true });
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
    if (["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code!))
      return undefined;
    throw error;
  }
}

const isFile = (path: string) =>
  lstat(path).then(
    (stat) => stat.isFile(),
    (error) => {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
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
      await mkdir(dirname(join(dir, key)), { recursive: true });
      const path = await localPath(dir, key);
      if (!path) throw outsideDir();
      await Bun.write(`${path}.type`, contentType);
      await Bun.write(path, file);
    },
    writeStream: async (key, chunks, contentType, signal) => {
      await mkdir(dirname(join(dir, key)), { recursive: true });
      const path = await localPath(dir, key);
      if (!path) throw outsideDir();
      // Written beside the file and renamed into place, so a failure leaves the old file, or none, and no half of a new one.
      const draft = `${path}.${randomBytes(6).toString("hex")}.part`;
      let size = 0;
      let renamed = false;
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
        await rename(draft, path);
        renamed = true;
        await Bun.write(`${path}.type`, contentType);
        return size;
      } catch (error) {
        await rm(draft, { force: true });
        if (renamed) await rm(path, { force: true });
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

/** Types a browser renders as a page or runs as a script. */
const ACTIVE_TYPE =
  /^(text\/(html|xml|javascript)|image\/svg\+xml|application\/(javascript|xml|[\w.+-]*\+xml))\b/i;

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
    // A page served inline would run on the app's origin.
    const disposition = ACTIVE_TYPE.test(file.type)
      ? claims.disposition.replace(/^inline/, "attachment")
      : claims.disposition;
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
