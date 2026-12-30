import { createHash, createHmac } from "node:crypto";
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

/** What file storage calls of Bun's `S3Client`. */
export interface S3Client {
  write(
    key: string,
    body: Blob | Response,
    options: {
      type: string;
      partSize?: number;
      queueSize?: number;
      retry?: number;
      /** Bun's client ignores it: there, only an error of the body stops an upload. */
      signal?: AbortSignal;
    },
  ): Promise<number>;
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

const RETRIES = 3;
const ABORT_TIMEOUT_MS = 30_000;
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
class S3Failure extends Error {
  constructor(
    readonly code: string,
    readonly retriable: boolean,
  ) {
    super(`S3: ${code}`);
  }
}

const tag = (xml: string, name: string) =>
  new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1];
/** `code` when it reads like one: it goes in an error, and the server chose it. */
const codeOr = (code: unknown, fallback: string) =>
  typeof code === "string" && /^\w{1,64}$/.test(code) ? code : fallback;

/** The region in an AWS endpoint, `auto` for another store's, and AWS's default without one: as Bun's client picks it. */
const regionOf = (endpoint: string | undefined) =>
  !endpoint || /s3\.amazonaws\.com/.test(endpoint)
    ? "us-east-1"
    : (/s3\.([^/]{1,64})\.amazonaws\.com/.exec(endpoint)?.[1] ?? "auto");

/**
 * The S3 client for a host without Bun, such as Node: `fetch`, signed with SigV4. It takes the settings and the
 * environment variables that `Bun.S3Client` takes, and makes the same links, so an app finds its files on either.
 */
export function fetchS3Client(settings: S3Settings): S3Client {
  const env = (name: string) =>
    process.env[`S3_${name}`] || process.env[`AWS_${name}`];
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
  const address = endpoint
    ? endpoint.includes("://")
      ? endpoint
      : `https://${endpoint}`
    : `https://${virtual ? `${settings.bucket}.` : ""}s3.${region}.amazonaws.com`;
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
    pathname.replace(/\/+$/, "") +
    (virtual ? "" : `/${encodePath(settings.bucket)}`);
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
    retry?: number;
  }
  const once = async (method: string, key: string, call: Call) => {
    const path = pathOf(key);
    const query = call.query ?? {};
    const by = signer();
    const signed = {
      "x-amz-content-sha256": UNSIGNED,
      "x-amz-date": by.time,
      ...(sessionToken && { "x-amz-security-token": sessionToken }),
    };
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${origin}${path}?${queryString(query)}`, {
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
        // A redirect would take the session token to another host.
        redirect: "manual",
      });
      text = await response.text();
    } catch (error) {
      if (call.signal?.aborted) throw call.signal.reason;
      const { code, cause } = error as { code?: unknown; cause?: any };
      const name = codeOr(cause?.code ?? code, "NetworkError");
      // Node gives up on an answer after 5 minutes: another try would take as long.
      throw new S3Failure(name, !/_(HEADERS|BODY)_TIMEOUT$/.test(name));
    }
    // Completing an upload can fail with a 200 that holds an error.
    if (response.ok && !text.includes("<Error>"))
      return { headers: response.headers, text };
    const { ok, status } = response;
    throw new S3Failure(
      codeOr(tag(text, "Code"), status === 404 ? "NotFound" : `HTTP_${status}`),
      ok || status >= 500 || status === 429,
    );
  };
  const send = async (method: string, key: string, call: Call = {}) => {
    for (let attempt = 0; ; attempt++)
      try {
        return await once(method, key, call);
      } catch (error) {
        if (
          attempt >= (call.retry ?? RETRIES) ||
          !(error instanceof S3Failure && error.retriable)
        )
          throw error;
        // Cut short by the signal, which the next attempt then throws for.
        await new Promise((resolve) => {
          setTimeout(resolve, 100 * 2 ** attempt);
          call.signal?.addEventListener("abort", resolve, { once: true });
        });
      }
  };

  const upload = async (
    key: string,
    response: Response,
    options: Parameters<S3Client["write"]>[2],
  ) => {
    const { type, retry, signal } = options;
    const { partSize = 5 * 1024 * 1024, queueSize = 5 } = options;
    const failed = new AbortController();
    const stop = signal
      ? AbortSignal.any([signal, failed.signal])
      : failed.signal;
    const chunks = response.body as unknown as AsyncIterable<Uint8Array>;
    const pieces = parts(abortable(chunks, stop), partSize);
    let piece = (await pieces.next()).value as Uint8Array<ArrayBuffer>;
    if (piece.byteLength < partSize) {
      await send("PUT", key, { type, body: piece, signal, retry });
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
        retry,
      }).then(({ headers }) => {
        etags[number - 1] = headers.get("etag") ?? "";
        flying.delete(part);
      });
      flying.add(part);
      part.catch((error) => failed.abort(error));
    };
    try {
      // Not aborted by `signal`: S3 may have begun the upload, and only its answer names it.
      const { text } = await send("POST", key, {
        query: { uploads: "" },
        type,
        retry,
        signal: AbortSignal.timeout(ABORT_TIMEOUT_MS),
      });
      uploadId = tag(text, "UploadId");
      if (!uploadId) throw new S3Failure("NoUploadId", false);
      let size = 0;
      while (piece.byteLength) {
        size += piece.byteLength;
        sendPart(piece);
        // Before the next piece is read, so no more than `queueSize` are held.
        if (flying.size >= queueSize) await Promise.race(flying);
        const next = await pieces.next();
        if (next.done) break;
        piece = next.value;
      }
      await Promise.all(flying);
      const list = etags.map(
        (etag, at) =>
          `<Part><PartNumber>${at + 1}</PartNumber><ETag>${etag}</ETag></Part>`,
      );
      const done = await send("POST", key, {
        query: { uploadId },
        type: "application/xml",
        body: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${list.join("")}</CompleteMultipartUpload>`,
        signal,
        retry,
      });
      if (!done.text.includes("<CompleteMultipartUploadResult"))
        throw new S3Failure("NoCompleteResult", false);
      return size;
    } catch (error) {
      failed.abort(error);
      // Closes the caller's stream, which waits here between two pieces.
      void pieces.return(undefined);
      // A part that lands after the abort would stay in the bucket.
      await Promise.allSettled(flying);
      if (uploadId)
        await send("DELETE", key, {
          query: { uploadId },
          signal: AbortSignal.timeout(ABORT_TIMEOUT_MS),
        }).catch(() => {});
      throw error;
    }
  };

  return {
    write: async (key, body, options) => {
      if (!(body instanceof Blob)) return upload(key, body, options);
      const { type, signal, retry } = options;
      await send("PUT", key, { type, body, signal, retry });
      return body.size;
    },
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
