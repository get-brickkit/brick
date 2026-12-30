import { createHash, createHmac } from "node:crypto";

const md5 = (value: Uint8Array | ArrayBuffer) =>
  createHash("md5").update(new Uint8Array(value)).digest();
const hmac = (key: string | Buffer, value: string) =>
  createHmac("sha256", key).update(value).digest();

/** Whether SigV4 with `secret` gives the signature the request carries, in its headers or its query. Works from the bytes on the wire, and shares no code with the client. */
export function isSigned(request: Request, secret: string): boolean {
  const [, path, search = ""] = /^https?:\/\/[^/]+([^?]*)\??(.*)$/.exec(
    request.url,
  )!;
  const url = new URL(request.url);
  const header = request.headers.get("authorization");
  const [, credential, names, given] = header
    ? (/^AWS4-HMAC-SHA256 Credential=(.+), SignedHeaders=(.+), Signature=(.+)$/.exec(
        header,
      ) ?? [])
    : [
        "",
        ...["X-Amz-Credential", "X-Amz-SignedHeaders", "X-Amz-Signature"].map(
          (name) => url.searchParams.get(name),
        ),
      ];
  if (!credential || !names || !given) return false;
  const time =
    request.headers.get("x-amz-date") ?? url.searchParams.get("X-Amz-Date")!;
  const canonical = [
    request.method,
    path,
    search
      .split("&")
      .filter((pair) => !pair.startsWith("X-Amz-Signature="))
      .sort()
      .join("&"),
    ...names.split(";").map((name) => `${name}:${request.headers.get(name)}`),
    "",
    names,
    request.headers.get("x-amz-content-sha256") ?? "UNSIGNED-PAYLOAD",
  ].join("\n");
  const [, ...scope] = credential.split("/");
  const digest = createHash("sha256").update(canonical).digest("hex");
  const signature = hmac(
    scope.reduce<string | Buffer>(hmac, `AWS4${secret}`),
    `AWS4-HMAC-SHA256\n${time}\n${scope.join("/")}\n${digest}`,
  ).toString("hex");
  return signature === given;
}

/** A clock that a test cannot move. */
const realNow = () => performance.timeOrigin + performance.now();
const timeOf = (date: string) =>
  Date.parse(
    date.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"),
  );
/** Whether a presigned link is over. */
const isOver = ({ searchParams }: URL) => {
  const date = searchParams.get("X-Amz-Date");
  if (!date) return false;
  const lasts = Number(searchParams.get("X-Amz-Expires")) * 1000;
  return timeOf(date) + lasts < realNow();
};

/** Whether the clock of a request signed in its headers is too far off, as S3 sees it. */
const isSkewed = ({ headers }: Request) => {
  const date = headers.get("x-amz-date");
  return !!date && Math.abs(timeOf(date) - realNow()) > 15 * 60_000;
};

/** One call to S3, such as `PUT`, `PUT part 2`, `POST begin` or `POST complete`. */
type Call = string;
/**
 * What goes wrong with a call. `"silent"`: S3 has the request and does nothing until the caller has gone. `"lost"`: it
 * does the work, and its answer cannot be read. A promise: it does the work once that resolves. A `Response` is the
 * answer in place of the work.
 */
type Fault = "silent" | "lost" | Promise<unknown> | Response | undefined;

/**
 * A stand-in for S3. It also does multipart: `uploads` says what happened to each, `failPart` makes one part answer 500,
 * and `partDelayMs` makes each part slow. Paths stay as they came on the wire, percent-encoded. It refuses a request that
 * `SK` did not sign, as S3 does. Set `fault` for a call to go wrong.
 */
export function fakeS3(status?: number, failPart?: number, partDelayMs = 0) {
  const objects = new Map<
    string,
    { body: ArrayBuffer; type: string; etag?: string }
  >();
  const requests: { method: string; path: string }[] = [];
  const calls: Call[] = [];
  const faulty: {
    /** Silent calls that have come whole, and those that the caller left. */
    waiting: number;
    gone: number;
    fault?: (call: Call) => Fault;
  } = { waiting: 0, gone: 0 };
  /** Objects removed by a DELETE, not the aborts of uploads. */
  const deleted: string[] = [];
  const uploads = {
    started: 0,
    parts: [] as number[],
    completed: 0,
    aborted: 0,
    open: new Set<string>(),
    inFlight: 0,
    maxInFlight: 0,
  };
  const pending = new Map<string, Map<number, ArrayBuffer>>();
  const types = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      const query = new URL(request.url).searchParams;
      const part = query.get("partNumber");
      const call =
        request.method +
        (query.has("uploads")
          ? " begin"
          : part
            ? ` part ${part}`
            : query.has("uploadId")
              ? request.method === "POST"
                ? " complete"
                : " abort"
              : "");
      calls.push(call);
      const fault = faulty.fault?.(call);
      if (fault instanceof Response) return fault;
      if (fault instanceof Promise) await fault;
      if (fault === "silent") {
        const left = new Promise((resolve) =>
          request.signal.addEventListener("abort", resolve),
        );
        await request.arrayBuffer();
        faulty.waiting++;
        await left;
        faulty.gone++;
        return new Response(null);
      }
      const response = await answer(request);
      if (fault === "lost") response.headers.set("content-encoding", "gzip");
      return fault === "lost"
        ? new Response("not gzip", { headers: response.headers })
        : response;
    },
  });
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const uploadId = url.searchParams.get("uploadId");
    requests.push({ method: request.method, path });
    if (status) return new Response("<Error/>", { status });
    if (!isSigned(request, "SK"))
      return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", {
        status: 403,
      });
    if (isOver(url) || isSkewed(request))
      return new Response("<Error><Code>AccessDenied</Code></Error>", {
        status: 403,
      });
    if (request.method === "POST" && url.searchParams.has("uploads")) {
      const id = `upload-${++uploads.started}`;
      uploads.open.add(id);
      pending.set(id, new Map());
      types.set(id, request.headers.get("content-type") ?? "");
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (request.method === "PUT" && uploadId) {
      const number = Number(url.searchParams.get("partNumber"));
      uploads.maxInFlight = Math.max(uploads.maxInFlight, ++uploads.inFlight);
      const body = await request
        .arrayBuffer()
        .then(async (body) => (await Bun.sleep(partDelayMs), body))
        .finally(() => uploads.inFlight--);
      if (number === failPart)
        return new Response("<Error><Code>InternalError</Code></Error>", {
          status: 500,
        });
      uploads.parts.push(body.byteLength);
      pending.get(uploadId)!.set(number, body);
      return new Response(null, {
        headers: { etag: `"${md5(body).toString("hex")}"` },
      });
    }
    if (request.method === "POST" && uploadId) {
      if (!uploads.open.has(uploadId))
        return new Response("<Error><Code>NoSuchUpload</Code></Error>", {
          status: 404,
        });
      const parts = [...pending.get(uploadId)!.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, part]) => part);
      objects.set(path, {
        body: await new Blob(parts).arrayBuffer(),
        type: types.get(uploadId) ?? "",
        etag: `"${md5(Buffer.concat(parts.map(md5))).toString("hex")}-${parts.length}"`,
      });
      uploads.open.delete(uploadId);
      uploads.completed++;
      return new Response(
        `<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>`,
      );
    }
    if (request.method === "DELETE" && uploadId) {
      uploads.open.delete(uploadId);
      uploads.aborted++;
      return new Response(null, { status: 204 });
    }
    if (request.method === "PUT") {
      objects.set(path, {
        body: await request.arrayBuffer(),
        type: request.headers.get("content-type") ?? "",
      });
      return new Response(null, { status: 200 });
    }
    if (request.method === "DELETE") {
      deleted.push(path);
      objects.delete(path);
      return new Response(null, { status: 204 });
    }
    const object = objects.get(path);
    return object
      ? new Response(object.body, {
          headers: {
            "content-type": object.type,
            ...(object.etag && { etag: object.etag }),
          },
        })
      : new Response("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
        });
  };
  return Object.assign(faulty, {
    server,
    requests,
    /** Every call, also those that went wrong. */
    calls,
    deleted,
    uploads,
    objects,
    endpoint: `http://localhost:${server.port}`,
  });
}
