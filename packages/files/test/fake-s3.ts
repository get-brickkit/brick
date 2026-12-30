import { createHash, createHmac } from "node:crypto";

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

/**
 * A stand-in for S3. It also does multipart: `uploads` says what happened to each, `failPart` makes one part answer 500,
 * and `partDelayMs` makes each part slow. Paths stay as they came on the wire, percent-encoded. It refuses a request that
 * `SK` did not sign, as S3 does.
 */
export function fakeS3(status?: number, failPart?: number, partDelayMs = 0) {
  const objects = new Map<string, { body: ArrayBuffer; type: string }>();
  const requests: { method: string; path: string }[] = [];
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
    fetch: async (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      const uploadId = url.searchParams.get("uploadId");
      requests.push({ method: request.method, path });
      if (status) return new Response("<Error/>", { status });
      if (!isSigned(request, "SK"))
        return new Response(
          "<Error><Code>SignatureDoesNotMatch</Code></Error>",
          { status: 403 },
        );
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
        const body = await request.arrayBuffer();
        if (partDelayMs) await Bun.sleep(partDelayMs);
        uploads.inFlight--;
        if (number === failPart)
          return new Response("<Error><Code>InternalError</Code></Error>", {
            status: 500,
          });
        uploads.parts.push(body.byteLength);
        pending.get(uploadId)!.set(number, body);
        return new Response(null, { headers: { etag: `"part-${number}"` } });
      }
      if (request.method === "POST" && uploadId) {
        const parts = [...pending.get(uploadId)!.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, part]) => part);
        objects.set(path, {
          body: await new Blob(parts).arrayBuffer(),
          type: types.get(uploadId) ?? "",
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
            headers: { "content-type": object.type },
          })
        : new Response("<Error><Code>NoSuchKey</Code></Error>", {
            status: 404,
          });
    },
  });
  return {
    server,
    requests,
    deleted,
    uploads,
    objects,
    endpoint: `http://localhost:${server.port}`,
  };
}
