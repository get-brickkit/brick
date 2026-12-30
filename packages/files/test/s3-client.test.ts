import { describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
  authorization,
  s3Client,
  presignedQuery,
  S3_PART_SIZE as PART,
  type S3Settings,
} from "../src/s3-client";
import { fakeS3 } from "./fake-s3";

const keys = { bucket: "crm", accessKeyId: "AK", secretAccessKey: "SK" };
const serve = (fetch: (request: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, fetch });
  return {
    [Symbol.dispose]: () => void server.stop(true),
    client: s3Client({
      ...keys,
      endpoint: `http://localhost:${server.port}`,
    }),
  };
};
const code = (call: Promise<unknown>) =>
  call.then(
    () => "no error",
    (error) => error.code,
  );
/** `parts` parts and one byte, as the body of a streamed write. */
const bodyOf = (parts: number) =>
  new Blob([new Uint8Array(parts * PART + 1).fill(7)]).stream();
const streamed = { type: "a/b" };

// The examples of "Authenticating Requests (AWS Signature Version 4)" in the Amazon S3 API reference.
describe("the signer, against AWS's published examples", () => {
  const signer = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    time: "20130524T000000Z",
  };
  const host = "examplebucket.s3.amazonaws.com";
  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const headers = (payload = "") => ({
    host,
    "x-amz-content-sha256": sha256(payload),
    "x-amz-date": signer.time,
  });
  const cases: [string, Parameters<typeof authorization>, string, string][] = [
    [
      "GET object",
      [signer, "GET", "/test.txt", {}, { ...headers(), range: "bytes=0-9" }],
      "host;range;x-amz-content-sha256;x-amz-date",
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    ],
    [
      "PUT object",
      [
        signer,
        "PUT",
        "/test%24file.text",
        {},
        {
          ...headers("Welcome to Amazon S3."),
          date: "Fri, 24 May 2013 00:00:00 GMT",
          "x-amz-storage-class": "REDUCED_REDUNDANCY",
        },
      ],
      "date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class",
      "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    ],
    [
      "GET bucket lifecycle",
      [signer, "GET", "/", { lifecycle: "" }, headers()],
      "host;x-amz-content-sha256;x-amz-date",
      "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    ],
    [
      "list objects",
      [signer, "GET", "/", { prefix: "J", "max-keys": "2" }, headers()],
      "host;x-amz-content-sha256;x-amz-date",
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    ],
  ];
  for (const [name, call, signedHeaders, signature] of cases)
    it(name, () => {
      expect(authorization(...call)).toBe(
        `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      );
    });

  it("presigned GET", () => {
    expect(presignedQuery(signer, host, "/test.txt", 86400)).toBe(
      "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404&X-Amz-SignedHeaders=host",
    );
  });
});

describe("the links, against Bun's own client", () => {
  const date = (url: string) => new URL(url).searchParams.get("X-Amz-Date");
  /** Both links, signed in the same second. */
  const both = (
    settings: Partial<S3Settings>,
    key: string,
    options: { contentDisposition?: string; type?: string } = {},
  ) => {
    const all = { ...keys, ...settings };
    const asked = { method: "GET", expiresIn: 90, ...options } as const;
    for (;;) {
      const bun = new Bun.S3Client(all).presign(key, asked);
      const ours = s3Client(all).presign(key, asked);
      if (date(bun) === date(ours)) return { bun, ours };
    }
  };

  it("makes the same link for every kind of address", () => {
    for (const settings of [
      {},
      { region: "eu-west-1" },
      { sessionToken: "a/b+c==" },
      { endpoint: "https://acc.r2.cloudflarestorage.com" },
      {
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        region: "us-west-004",
      },
      { endpoint: "https://s3.eu-central-1.amazonaws.com" },
      { endpoint: "https://s3.amazonaws.com" },
      { endpoint: "http://localhost:9000" },
      { endpoint: "https://localhost:443/" },
      { endpoint: "minio.example.com" },
      { endpoint: "https://x.example.com/storage/v1/s3/" },
      { virtualHostedStyle: true, region: "eu-west-1" },
      { virtualHostedStyle: true, endpoint: "https://crm.s3.example.com" },
      { bucket: "crm/" },
      { bucket: "/crm", endpoint: "http://localhost:9000" },
      { bucket: "crm/sub/" },
    ] satisfies Partial<S3Settings>[]) {
      const { bun, ours } = both(settings, "files/acme/k");
      expect(ours).toBe(bun);
    }
  });

  it("makes the same link for odd keys, dispositions and types", () => {
    for (const key of [
      "a b/ü+c'(1)!*~$&=@:;,.txt",
      "acme%20corp/%2e%2e/x",
      "日本/😀?x=1#y",
      "a//b/ c ",
    ]) {
      const { bun, ours } = both({}, key, {
        contentDisposition: `inline; filename="a_b.pdf"; filename*=UTF-8''%C3%A9'(x)*!.pdf`,
        type: "image/png",
      });
      expect(ours).toBe(bun);
    }
  });

  it("reads the environment variables that Bun reads, S3_ before AWS_", async () => {
    const script = `
      import { s3Client } from ${JSON.stringify(new URL("../src/s3-client.ts", import.meta.url).pathname)};
      const date = (url) => new URL(url).searchParams.get("X-Amz-Date");
      const options = { method: "GET", expiresIn: 60 };
      for (;;) {
        const bun = new Bun.S3Client({ bucket: "b" }).presign("k", options);
        const ours = s3Client({ bucket: "b" }).presign("k", options);
        if (date(bun) !== date(ours)) continue;
        console.log(JSON.stringify([bun, ours]));
        break;
      }`;
    const aws = {
      AWS_ACCESS_KEY_ID: "aws-id",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      AWS_SESSION_TOKEN: "aws-token",
      AWS_REGION: "aws-region",
      AWS_ENDPOINT: "https://aws.example.com",
    };
    const s3 = Object.fromEntries(
      Object.entries(aws).map(([name, value]) => [
        name.replace("AWS_", "S3_"),
        value.replace("aws", "s3"),
      ]),
    );
    for (const [env, host] of [
      [aws, "aws.example.com"],
      [{ ...aws, ...s3 }, "s3.example.com"],
      // An empty one counts: it leaves the AWS_ one out.
      [{ ...aws, S3_SESSION_TOKEN: "" }, "aws.example.com"],
      [{ ...aws, S3_REGION: "" }, "aws.example.com"],
      [{ ...aws, S3_ENDPOINT: "" }, "s3.aws-region.amazonaws.com"],
    ] as const) {
      const ran = Bun.spawnSync([process.execPath, "-e", script], {
        env: { PATH: process.env.PATH, ...env },
      });
      const [bun, ours] = JSON.parse(ran.stdout.toString());
      expect(ours).toBe(bun);
      expect(new URL(ours).host).toBe(host);
    }
  });
});

describe("the requests", () => {
  it("sends signed calls, with a session token and any key", async () => {
    const fake = fakeS3();
    try {
      const client = s3Client({
        ...keys,
        endpoint: fake.endpoint,
        sessionToken: "a/b+c==",
      });
      for (const key of ["a b/ü+c'(1)!*.txt", "acme%20corp/日本/q?x=1#y"]) {
        const type = "text/plain;  charset=utf-8";
        expect(await client.write(key, new Blob(["hey"]), { type })).toBe(3);
        expect((await client.stat(key)).type).toBe(type);
        const link = client.presign(key, { method: "GET", expiresIn: 60 });
        expect(await (await fetch(link)).text()).toBe("hey");
        await client.delete(key);
        expect(await code(client.stat(key))).toBe("NotFound");
      }
      const wrong = s3Client({
        ...keys,
        endpoint: fake.endpoint,
        secretAccessKey: "other",
      });
      expect(
        await code(wrong.write("k", new Blob(["x"]), { type: "a/b" })),
      ).toBe("SignatureDoesNotMatch");
    } finally {
      fake.server.stop(true);
    }
  });

  it("uploads a stream in parts, at most three at once, in order, also when one is sent again", async () => {
    const fake = fakeS3(undefined, undefined, 50);
    let first = 0;
    fake.fault = (call) =>
      call === "PUT part 1" && ++first === 1
        ? new Response(null, { status: 503 })
        : undefined;
    try {
      const client = s3Client({ ...keys, endpoint: fake.endpoint });
      const bytes = new Uint8Array(6 * PART + 3).map((_, i) => i % 251);
      const size = await client.write(
        "k",
        new Blob([bytes]).stream(),
        streamed,
      );
      expect(size).toBe(bytes.length);
      expect(fake.uploads).toMatchObject({
        completed: 1,
        aborted: 0,
        maxInFlight: 3,
      });
      const stored = fake.objects.get("/crm/k")!;
      expect(stored.type).toBe("a/b");
      expect(Buffer.from(stored.body).equals(bytes)).toBe(true);
    } finally {
      fake.server.stop(true);
    }
  });

  it("sends a failed call again, and gives up on one that S3 refuses", async () => {
    let calls = 0;
    using flaky = serve(() =>
      ++calls < 3
        ? new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 })
        : new Response(null, { status: 204 }),
    );
    await flaky.client.delete("k");
    expect(calls).toBe(3);
    calls = 0;
    using refused = serve(() => {
      calls++;
      return new Response("<Error><Code>AccessDenied</Code></Error>", {
        status: 403,
      });
    });
    expect(await code(refused.client.delete("k"))).toBe("AccessDenied");
    expect(calls).toBe(1);
  });

  it.each([
    [
      "Node",
      new TypeError("fetch failed", {
        cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
      }),
    ],
    ["Bun", new DOMException("The operation timed out.", "TimeoutError")],
  ])(
    "does not send a call again when S3 never answered it, as fetch says after 5 minutes on %s",
    async (_, error) => {
      const fetched = spyOn(globalThis, "fetch").mockRejectedValue(error);
      try {
        const client = s3Client({ ...keys, endpoint: "http://localhost" });
        expect(await code(client.delete("k"))).toBe("Timeout");
        expect(fetched).toHaveBeenCalledTimes(1);
      } finally {
        fetched.mockRestore();
      }
    },
  );

  it("sends a call again, with the whole body, when its answer breaks or the body stalled", async () => {
    const fake = fakeS3();
    try {
      const client = s3Client({ ...keys, endpoint: fake.endpoint });
      let calls = 0;
      fake.fault = () =>
        ++calls === 1
          ? "lost"
          : calls === 2
            ? new Response("<Error><Code>RequestTimeout</Code></Error>", {
                status: 400,
              })
            : undefined;
      await client.write("k", new Blob(["hey"]), { type: "a/b" });
      expect(calls).toBe(3);
      expect(Buffer.from(fake.objects.get("/crm/k")!.body).toString()).toBe(
        "hey",
      );
    } finally {
      fake.server.stop(true);
    }
  });

  it("does not send a call again once it was interrupted", async () => {
    const stop = new AbortController();
    let calls = 0;
    using s3 = serve(() => {
      calls++;
      // While the client waits before the next try.
      setTimeout(() => stop.abort(new Error("interrupted")), 20);
      return new Response(null, { status: 503 });
    });
    const write = s3.client.write("k", new Blob(["x"]), {
      type: "a/b",
      signal: stop.signal,
    });
    await expect(write).rejects.toThrow("interrupted");
    expect(calls).toBe(1);
  });

  it("knows its file when the answer to completing the upload is lost, and no other file", async () => {
    const fake = fakeS3();
    try {
      const client = s3Client({ ...keys, endpoint: fake.endpoint });
      let completes = 0;
      fake.fault = (call) =>
        call === "POST complete" && ++completes === 1 ? "lost" : undefined;
      expect(await client.write("k", bodyOf(2), streamed)).toBe(2 * PART + 1);
      expect(completes).toBe(2);
      completes = 0;
      fake.fault = (call) => {
        if (call !== "POST complete") return undefined;
        // The store gave the upload up, and holds the file from before.
        fake.uploads.open.clear();
        return undefined;
      };
      const other = new Blob([new Uint8Array(PART)]).stream();
      expect(await code(client.write("k", other, streamed))).toBe(
        "NoSuchUpload",
      );
      // The same bytes, stored with another type.
      expect(
        await code(client.write("k", bodyOf(2), { type: "text/html" })),
      ).toBe("NoSuchUpload");
    } finally {
      fake.server.stop(true);
    }
  });

  it("sends a Blob in one request up to 100 MiB, and a larger one in parts", async () => {
    const fake = fakeS3();
    try {
      const client = s3Client({ ...keys, endpoint: fake.endpoint });
      const mib = new Uint8Array(1024 * 1024);
      const blob = (count: number) =>
        new Blob(Array.from({ length: count }, (_, i) => mib.fill(i).slice()));
      await client.write("k", blob(100), streamed);
      expect(fake.calls).toEqual(["PUT"]);
      const large = blob(101);
      expect(await client.write("k", large, streamed)).toBe(large.size);
      expect(fake.uploads).toMatchObject({ completed: 1, maxInFlight: 3 });
      expect(
        Buffer.from(fake.objects.get("/crm/k")!.body).equals(
          Buffer.from(await large.arrayBuffer()),
        ),
      ).toBe(true);
    } finally {
      fake.server.stop(true);
    }
  });

  it.each([
    ["an error", "<Error><Code>InternalError</Code></Error>", "InternalError"],
    ["nothing", "", "NoCompleteResult"],
  ])(
    "aborts the upload when completing it answers 200 with %s",
    async (_, answer, failure) => {
      const calls: string[] = [];
      using s3 = serve(async (request) => {
        await request.arrayBuffer();
        const query = new URL(request.url).searchParams;
        calls.push(`${request.method} ${query.get("partNumber") ?? ""}`.trim());
        if (query.has("uploads"))
          return new Response("<UploadId>a+/=b</UploadId>");
        expect(query.get("uploadId")).toBe("a+/=b");
        return request.method === "POST"
          ? new Response(answer)
          : new Response(null, { headers: { etag: '"x"' } });
      });
      expect(await code(s3.client.write("k", bodyOf(1), streamed))).toBe(
        failure,
      );
      // An error in a 200 is one that S3 asks to try again.
      const completes = failure === "InternalError" ? 4 : 1;
      expect(calls[0]).toBe("POST");
      // Parts sent at once arrive in any order.
      expect(calls.slice(1, 3).sort()).toEqual(["PUT 1", "PUT 2"]);
      expect(calls.slice(3)).toEqual([
        ...Array(completes).fill("POST"),
        "DELETE",
      ]);
    },
  );

  it.each([
    ["a part fails", "PUT"],
    ["the upload cannot begin", "POST"],
  ])("cancels the stream it reads when %s", async (_, refused) => {
    using s3 = serve((request) =>
      request.method === "POST" && refused !== "POST"
        ? new Response("<UploadId>u</UploadId>")
        : new Response(null, { status: 403 }),
    );
    const cancelled = Promise.withResolvers<void>();
    const endless = new ReadableStream({
      pull: (controller) => controller.enqueue(new Uint8Array(PART)),
      cancel: () => cancelled.resolve(),
    });
    const write = s3.client.write("k", endless, streamed);
    expect(await code(write)).toBe("HTTP_403");
    await cancelled.promise;
  });

  it("stops an upload that is waiting for a part when its signal aborts, and aborts it before it ends", async () => {
    const stop = new AbortController();
    let aborted = false;
    using s3 = serve(async (request) => {
      const query = new URL(request.url).searchParams;
      if (query.has("uploads")) return new Response("<UploadId>u</UploadId>");
      if (request.method === "PUT") {
        stop.abort(new Error("interrupted"));
        await new Promise(() => {});
      }
      aborted = request.method === "DELETE";
      return new Response(null, { status: 204 });
    });
    const write = s3.client.write("k", bodyOf(4), {
      ...streamed,
      signal: stop.signal,
    });
    await expect(write).rejects.toThrow("interrupted");
    expect(aborted).toBe(true);
  });

  it("fails at once when a part fails while the stream waits", async () => {
    using s3 = serve((request) =>
      request.method === "POST"
        ? new Response("<UploadId>u</UploadId>")
        : new Response(null, { status: 403 }),
    );
    const stuck = new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(PART)),
    });
    expect(await code(s3.client.write("k", stuck, streamed))).toBe("HTTP_403");
  });

  it("never sends the credentials to a redirect's host, or puts them in an error", async () => {
    let reached = false;
    using other = serve(() => {
      reached = true;
      return new Response(null);
    });
    const target = other.client.presign("k", { method: "GET", expiresIn: 9 });
    using s3 = serve(() => Response.redirect(target, 307));
    const error = await s3.client.delete("k").catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "HTTP_307" });
    const answer = await s3.client.get("k", AbortSignal.timeout(5000));
    expect(answer.status).toBe(307);
    expect(reached).toBe(false);

    for (const settings of [
      { bucket: "b" },
      { ...keys, accessKeyId: "s3cret\n" },
      { ...keys, sessionToken: "s3cret\r\nx: y" },
      { ...keys, region: "s3cret é" },
      { ...keys, endpoint: "ftp://user:s3cret@host" },
      { ...keys, endpoint: "http:/user:s3cret@host" },
      { ...keys, endpoint: "https//user:s3cret@host" },
    ]) {
      const env = { ...process.env };
      for (const name of Object.keys(env))
        if (/^(S3|AWS)_/.test(name)) delete process.env[name];
      try {
        expect(() => s3Client(settings)).toThrow(/^s3\(\): (?!.*s3cret)/);
      } finally {
        Object.assign(process.env, env);
      }
    }
  });
});
