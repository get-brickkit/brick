import { createHash, createHmac } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { abortable, parts } from "@brickkit/core/part";

export interface S3Settings {
  bucket: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  region?: string;
  endpoint?: string;
  virtualHostedStyle?: boolean;
}

interface WriteOptions {
  type: string;
  signal?: AbortSignal;
}

/** What file storage calls of S3. A call fails with `S3Failure`, or with what `body` threw or `signal` gave. */
export interface S3Client {
  /** Returns the size. After `signal` or an error of `body`, it ends once the upload is given up. */
  write(
    key: string,
    body: Blob | AsyncIterable<Uint8Array>,
    options: WriteOptions,
  ): Promise<number>;
  /** The answer as it comes, whatever its status. */
  get(key: string, signal: AbortSignal): Promise<Response>;
  stat(key: string): Promise<{ type: string }>;
  delete(key: string): Promise<void>;
  presign(
    key: string,
    options: {
      method: "GET";
      expiresIn: number;
      contentDisposition?: string;
      type?: string;
    },
  ): string;
}

/** A streamed body goes in parts of this size, at most `QUEUE_SIZE` at a time: S3 allows 10,000 parts, so a body up to 80 GB. */
export const S3_PART_SIZE = 8 * 1024 * 1024;
const QUEUE_SIZE = 3;
/** A larger `Blob` goes in parts too: S3 takes no single PUT over 5 GiB. */
const MAX_PUT_SIZE = 100 * 1024 * 1024;
const RETRIES = 3;
const UPLOAD_CONTROL_TIMEOUT_MS = 30_000;
const UNSIGNED = "UNSIGNED-PAYLOAD";

const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodePath = (path: string) => path.split("/").map(encode).join("/");
const queryString = (query: Record<string, string>) =>
  Object.entries(query)
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map((pair) => pair.join("="))
    .join("&");

interface Signer {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** When it signs, as SigV4 writes a time: `20130524T000000Z`. */
  time: string;
}

export const amzTime = (date: Date) =>
  date.toISOString().replace(/[-:]|\.\d+/g, "");

const scopeOf = ({ time, region }: Signer) =>
  `${time.slice(0, 8)}/${region}/s3/aws4_request`;

/** The SigV4 signature of a request to S3. `path` is already encoded, header names are lowercase, and every header given is signed. */
function signature(
  signer: Signer,
  method: string,
  path: string,
  query: Record<string, string>,
  headers: Record<string, string>,
): string {
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    path,
    queryString(query),
    ...names.map((name) => `${name}:${headers[name]!.trim()}`),
    "",
    names.join(";"),
    headers["x-amz-content-sha256"] ?? UNSIGNED,
  ].join("\n");
  const scope = scopeOf(signer);
  const hmac = (key: string | Buffer, value: string) =>
    createHmac("sha256", key).update(value).digest();
  const key = scope
    .split("/")
    .reduce<string | Buffer>(hmac, `AWS4${signer.secretAccessKey}`);
  return hmac(
    key,
    [
      "AWS4-HMAC-SHA256",
      signer.time,
      scope,
      createHash("sha256").update(canonical).digest("hex"),
    ].join("\n"),
  ).toString("hex");
}

/** The `Authorization` header of a request with these headers. */
export const authorization = (
  signer: Signer,
  method: string,
  path: string,
  query: Record<string, string>,
  headers: Record<string, string>,
) =>
  `AWS4-HMAC-SHA256 Credential=${signer.accessKeyId}/${scopeOf(signer)}, SignedHeaders=${Object.keys(headers).sort().join(";")}, Signature=${signature(signer, method, path, query, headers)}`;

/** The query of a presigned GET, signature included. */
export function presignedQuery(
  signer: Signer,
  host: string,
  path: string,
  expiresIn: number,
  extra: Record<string, string> = {},
): string {
  const query: Record<string, string> = {
    ...extra,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${signer.accessKeyId}/${scopeOf(signer)}`,
    "X-Amz-Date": signer.time,
    "X-Amz-Expires": String(expiresIn),
    "X-Amz-SignedHeaders": "host",
  };
  query["X-Amz-Signature"] = signature(signer, "GET", path, query, { host });
  return queryString(query);
}

/** A call that failed. Its message is only a code, so it holds no URL, header or key. */
export class S3Failure extends Error {
  constructor(
    readonly code: string,
    readonly retriable: boolean,
  ) {
    super(`S3: ${code}`);
  }
}

const tag = (xml: string, name: string) =>
  new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1];
/** The code in an error of S3. */
export const codeOf = (xml: string) => codeOr(tag(xml, "Code"), "");
/** `code` when it reads like one: it goes in an error, and the server chose it. */
const codeOr = (code: unknown, fallback: string) =>
  typeof code === "string" && /^\w{1,64}$/.test(code) ? code : fallback;

/** The region in an AWS endpoint, `auto` for another store's, and AWS's default without one: as Bun's client picks it. */
const regionOf = (endpoint: string | undefined) =>
  !endpoint || /s3\.amazonaws\.com/.test(endpoint)
    ? "us-east-1"
    : (/s3\.([^/]{1,64})\.amazonaws\.com/.exec(endpoint)?.[1] ?? "auto");

/** The entity tag that S3 gives an object made of these parts, when theirs are MD5 sums. */
const etagOf = (parts: readonly string[]) =>
  `${createHash("md5")
    .update(Buffer.from(parts.join("").replaceAll('"', ""), "hex"))
    .digest("hex")}-${parts.length}`;

/**
 * Bun reads a `Bun.file()` or an `S3File` only when it is sent, and what it reads then may not be what `size` says.
 * This gives the sizes that are right for one, none when they are unknown, and `undefined` for bytes in memory.
 */
async function sizesOfSource(
  blob: Blob & {
    stat?(): Promise<{ size: number; isFile?(): boolean } | undefined>;
  },
): Promise<number[] | undefined> {
  if (Number.isNaN(blob.size)) return [];
  try {
    const stat = await blob.stat?.();
    // `size` is that of a slice, or of the file when it was first asked for.
    return stat && (stat.isFile?.() ? [blob.size, stat.size] : []);
  } catch {
    // Reading it says what is wrong.
    return [];
  }
}

/** An S3 client on `fetch`, signed with SigV4. It takes the settings and the environment variables that `Bun.S3Client` takes, and makes the same links. */
export function s3Client(settings: S3Settings): S3Client {
  const env = (name: string) =>
    process.env[`S3_${name}`] ?? process.env[`AWS_${name}`];
  const accessKeyId = settings.accessKeyId || env("ACCESS_KEY_ID");
  const secretAccessKey = settings.secretAccessKey || env("SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey)
    throw Object.assign(
      new Error(
        "s3(): no credentials. Pass accessKeyId and secretAccessKey, or set S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (or the AWS_ names).",
      ),
      { code: "ERR_S3_MISSING_CREDENTIALS" },
    );
  const sessionToken = settings.sessionToken || env("SESSION_TOKEN");
  const endpoint = settings.endpoint || env("ENDPOINT");
  const region = settings.region || env("REGION") || regionOf(endpoint);
  const virtual = settings.virtualHostedStyle;
  const bucket = settings.bucket.replace(/^\/+/, "").replace(/(?<!\/)\/+$/, "");
  const address = endpoint
    ? endpoint.includes("://")
      ? endpoint
      : `https://${endpoint}`
    : `https://${virtual ? `${bucket}.` : ""}s3.${region}.amazonaws.com`;
  const url = URL.canParse(address) ? new URL(address) : undefined;
  // The value stays out of the error: it may hold a password. With a slash missing, that is in the path, which traces show.
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname.includes("@"))
    throw new Error("s3(): endpoint must be an http or https URL");
  // Node's fetch quotes a header it refuses in its error, which traces record.
  for (const [name, value] of Object.entries({
    accessKeyId,
    sessionToken,
    region,
  }))
    if (value && /[^\x21-\x7e]/.test(value))
      throw new Error(
        `s3(): ${name} holds a space, a line break or another character that a header cannot carry`,
      );
  const { origin, host, pathname } = url;
  const root =
    pathname.replace(/\/+$/, "") + (virtual ? "" : `/${encodePath(bucket)}`);
  const pathOf = (key: string) => `${root}/${encodePath(key)}`;
  const signer = (): Signer => ({
    accessKeyId,
    secretAccessKey,
    region,
    time: amzTime(new Date()),
  });

  interface Call {
    query?: Record<string, string>;
    type?: string;
    body?: Blob | Uint8Array<ArrayBuffer> | string;
    signal?: AbortSignal;
  }
  // Signed in its headers, so its URL is the plain address of the object.
  const request = (method: string, key: string, call: Call) => {
    const path = pathOf(key);
    const query = call.query ?? {};
    const by = signer();
    const signed = {
      "x-amz-content-sha256": UNSIGNED,
      "x-amz-date": by.time,
      ...(sessionToken && { "x-amz-security-token": sessionToken }),
    };
    return fetch(`${origin}${path}?${queryString(query)}`, {
      method,
      headers: {
        ...signed,
        authorization: authorization(by, method, path, query, {
          ...signed,
          host,
        }),
        ...(call.type && { "content-type": call.type }),
      },
      body: call.body,
      signal: call.signal,
      // S3 answers a signed request itself, so a redirect is an error.
      redirect: "manual",
    });
  };
  const once = async (method: string, key: string, call: Call) => {
    let response: Response;
    let text: string;
    try {
      response = await request(method, key, call);
      text = await response.text();
    } catch (error) {
      const { name, code, cause } = error as Error & {
        code?: unknown;
        cause?: any;
      };
      // Bun gives up on a silent server after 5 minutes, and Node on any request: another try would take as long.
      if (
        name === "TimeoutError" ||
        /_(HEADERS|BODY)_TIMEOUT$/.test(cause?.code)
      )
        throw new S3Failure("Timeout", false);
      throw new S3Failure(codeOr(cause?.code ?? code, "NetworkError"), true);
    }
    // Completing an upload can fail with a 200 that holds an error.
    if (response.ok && !text.includes("<Error>"))
      return { headers: response.headers, text };
    const { ok, status } = response;
    const code = codeOr(
      tag(text, "Code"),
      status === 404 ? "NotFound" : `HTTP_${status}`,
    );
    throw new S3Failure(
      code,
      // S3 answers 400 when a body stalled on its way.
      ok || status >= 500 || status === 429 || code === "RequestTimeout",
    );
  };
  const send = async (method: string, key: string, call: Call = {}) => {
    for (let attempt = 0; ; attempt++)
      try {
        return await once(method, key, call);
      } catch (error) {
        const { signal } = call;
        const failure = error as S3Failure;
        // What `UPLOAD_CONTROL_TIMEOUT_MS` ends is a failure of S3.
        if (signal?.aborted)
          throw signal.reason?.name === "TimeoutError"
            ? new S3Failure("Timeout", false)
            : signal.reason;
        if (attempt >= RETRIES || !failure.retriable) throw failure;
        // Cut short by the signal, which the next try then ends for.
        await wait(100 * 2 ** attempt, undefined, { signal }).catch(() => {});
      }
  };

  const complete = async (
    key: string,
    uploadId: string,
    etags: readonly string[],
    { type, signal }: WriteOptions,
  ) => {
    const list = etags.map(
      (etag, at) =>
        `<Part><PartNumber>${at + 1}</PartNumber><ETag>${etag}</ETag></Part>`,
    );
    try {
      const { text } = await send("POST", key, {
        query: { uploadId },
        type: "application/xml",
        body: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${list.join("")}</CompleteMultipartUpload>`,
        signal,
      });
      if (!text.includes("<CompleteMultipartUploadResult"))
        throw new S3Failure("NoCompleteResult", false);
    } catch (error) {
      if ((error as S3Failure).code !== "NoSuchUpload") throw error;
      // The answer to an earlier try may have been lost, with the file stored.
      const stored = await send("HEAD", key, { signal }).catch(() => undefined);
      if (
        stored?.headers.get("etag")?.replaceAll('"', "") !== etagOf(etags) ||
        stored.headers.get("content-type") !== type
      )
        throw error;
    }
  };

  /** `sizes`: the body must have one of them, when any is given. */
  const upload = async (
    key: string,
    body: AsyncIterable<Uint8Array>,
    options: WriteOptions,
    sizes: readonly number[] = [],
  ) => {
    const { type, signal } = options;
    const check = (size: number) => {
      if (sizes.length && !sizes.includes(size))
        throw new S3Failure("FileChanged", false);
    };
    const failed = new AbortController();
    const stop = signal
      ? AbortSignal.any([signal, failed.signal])
      : failed.signal;
    const sent: Uint8Array<ArrayBuffer>[] = [];
    const pieces = parts(abortable(body, stop), S3_PART_SIZE, sent);
    let piece: Uint8Array<ArrayBuffer> = (await pieces.next()).value!;
    if (piece.byteLength < S3_PART_SIZE) {
      check(piece.byteLength);
      await send("PUT", key, { type, body: piece, signal });
      return piece.byteLength;
    }
    let uploadId: string | undefined;
    const etags: string[] = [];
    const flying = new Set<Promise<void>>();
    const sendPart = (body: Uint8Array<ArrayBuffer>) => {
      const number = etags.push("");
      const part = send("PUT", key, {
        query: { partNumber: String(number), uploadId: uploadId! },
        body,
        signal: stop,
      }).then(({ headers }) => {
        etags[number - 1] = headers.get("etag") ?? "";
        flying.delete(part);
        sent.push(body);
      });
      flying.add(part);
      part.catch((error) => failed.abort(error));
    };
    try {
      // Not aborted by `signal`: S3 may have begun the upload, and only its answer names it.
      const { text } = await send("POST", key, {
        query: { uploads: "" },
        type,
        signal: AbortSignal.timeout(UPLOAD_CONTROL_TIMEOUT_MS),
      });
      uploadId = tag(text, "UploadId");
      if (!uploadId) throw new S3Failure("NoUploadId", false);
      let size = 0;
      while (piece.byteLength) {
        size += piece.byteLength;
        sendPart(piece);
        // Before the next piece is read, so no more than `QUEUE_SIZE` are held.
        if (flying.size >= QUEUE_SIZE) await Promise.race(flying);
        const next = await pieces.next();
        if (next.done) break;
        piece = next.value;
      }
      check(size);
      await Promise.all(flying);
      await complete(key, uploadId, etags, options);
      return size;
    } catch (error) {
      failed.abort(error);
      // Closes the caller's stream, which waits here between two pieces.
      void pieces.return(undefined);
      // Cancelled by now. The abort is then the last that S3 hears of the upload.
      await Promise.allSettled(flying);
      if (uploadId)
        await send("DELETE", key, {
          query: { uploadId },
          signal: AbortSignal.timeout(UPLOAD_CONTROL_TIMEOUT_MS),
        }).catch(() => {});
      throw error;
    }
  };

  return {
    write: async (key, body, options) => {
      if (!(body instanceof Blob)) return upload(key, body, options);
      const sizes = await sizesOfSource(body);
      if (sizes || body.size > MAX_PUT_SIZE)
        return upload(
          key,
          body.stream() as unknown as AsyncIterable<Uint8Array>,
          options,
          sizes ?? [body.size],
        );
      await send("PUT", key, { ...options, body });
      return body.size;
    },
    get: (key, signal) => request("GET", key, { signal }),
    stat: async (key) => {
      const { headers } = await send("HEAD", key);
      return { type: headers.get("content-type") ?? "" };
    },
    delete: async (key) => {
      await send("DELETE", key);
    },
    presign: (key, { expiresIn, contentDisposition, type }) => {
      const path = pathOf(key);
      const query = presignedQuery(signer(), host, path, expiresIn, {
        ...(sessionToken && { "X-Amz-Security-Token": sessionToken }),
        ...(contentDisposition && {
          "response-content-disposition": contentDisposition,
        }),
        ...(type && { "response-content-type": type }),
      });
      return `${origin}${path}?${query}`;
    },
  };
}
