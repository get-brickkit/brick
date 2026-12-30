import { describe, expect, it } from "bun:test";
import { files as named } from "@brickkit/files";
import { Effect, Fiber, Stream } from "effect";
import { r2Files, type R2 } from "../src/cloudflare/files";

const MIB = 1024 * 1024;

function bucket(failPart?: number) {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const uploads = { open: 0, parts: [] as number[] };
  const links: object[] = [];
  const r2: R2 = {
    put: async (key, bytes, { httpMetadata }) => {
      objects.set(key, {
        bytes: new Uint8Array(bytes).slice(),
        type: httpMetadata!.contentType!,
      });
    },
    get: async (key) => {
      const found = objects.get(key);
      return found
        ? {
            httpMetadata: { contentType: found.type },
            arrayBuffer: async () => found.bytes.slice().buffer as ArrayBuffer,
          }
        : null;
    },
    head: async (key) => {
      const found = objects.get(key);
      return found ? { httpMetadata: { contentType: found.type } } : null;
    },
    delete: async (key) => void objects.delete(key),
    createMultipartUpload: async (key, { httpMetadata }) => {
      uploads.open++;
      const parts: Uint8Array[] = [];
      return {
        uploadPart: async (number, bytes) => {
          if (number === failPart) throw new Error("R2 is down");
          uploads.parts.push(bytes.byteLength);
          parts[number - 1] = bytes.slice();
          return number;
        },
        complete: async () => {
          uploads.open--;
          objects.set(key, {
            bytes: new Uint8Array(Buffer.concat(parts)),
            type: httpMetadata!.contentType!,
          });
        },
        abort: async () => void uploads.open--,
      };
    },
  };
  const driver = r2Files(
    async () => r2,
    async (request) => {
      links.push(request);
      return "https://signed";
    },
  );
  const files = named("test", { driver }).in("acme", { ids: "key" });
  const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(
      Effect.provideService(
        effect as Effect.Effect<A, E>,
        named("test"),
        driver,
      ),
    );
  return { files, run, objects, uploads, links };
}
const megabytes = (count: number) =>
  Stream.range(1, count).pipe(Stream.map((n) => new Uint8Array(MIB).fill(n)));

describe("files in R2", () => {
  it("keeps a file with its type, by tenant", async () => {
    const { files, run, objects } = bucket();
    await run(
      files.put(new Blob(["paid"], { type: "text/plain" }), { id: "a" }),
    );
    expect([...objects.keys()]).toEqual(["acme/a"]);
    const read = (await run(files.get("a")))!;
    expect(await read.text()).toBe("paid");
    // Some versions of Bun add a charset.
    expect(read.type).toStartWith("text/plain");
    await run(files.delete("a"));
    expect(await run(files.get("a"))).toBeUndefined();
  });

  it("streams in parts of one size, and a small one in one go", async () => {
    const { files, run, objects, uploads } = bucket();
    const big = await run(
      files.putStream(megabytes(20), { id: "big", maxBytes: 20 * MIB }),
    );
    expect(big.size).toBe(20 * MIB);
    expect(uploads).toEqual({ open: 0, parts: [8 * MIB, 8 * MIB, 4 * MIB] });
    const { bytes } = objects.get("acme/big")!;
    expect([bytes[0], bytes[8 * MIB], bytes.at(-1)]).toEqual([1, 9, 20]);
    await run(
      files.putStream(megabytes(16), { id: "even", maxBytes: 16 * MIB }),
    );
    expect(objects.get("acme/even")!.bytes.byteLength).toBe(16 * MIB);
    uploads.parts.length = 0;
    await run(files.putStream(megabytes(1), { id: "small", maxBytes: MIB }));
    await run(files.putStream(Stream.empty, { id: "empty", maxBytes: MIB }));
    expect(uploads.parts).toEqual([]);
    expect(objects.get("acme/empty")!.bytes.byteLength).toBe(0);
  });

  it("does not store a file whose put was interrupted while it was read", async () => {
    const { files, run, objects } = bucket();
    await run(files.put(new Blob(["old"]), { id: "a" }));
    const reading = Promise.withResolvers<void>();
    const read = Promise.withResolvers<ArrayBuffer>();
    const file = Object.assign(new Blob(["new"]), {
      arrayBuffer: () => (reading.resolve(), read.promise),
    });
    const put = run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(files.put(file, { id: "a" }));
        yield* Effect.promise(() => reading.promise);
        yield* Effect.sync(() =>
          setTimeout(() => read.resolve(new ArrayBuffer(3))),
        );
        yield* Fiber.interrupt(fiber);
      }),
    );
    await put;
    expect(new TextDecoder().decode(objects.get("acme/a")!.bytes)).toBe("old");
  });

  it("leaves the old file and no upload when a stream or R2 fails", async () => {
    for (const [stream, failPart, message] of [
      [Stream.concat(megabytes(10), Stream.fail(new Error("cut"))), 0, "cut"],
      [megabytes(12), 0, "longer than maxBytes"],
      [megabytes(10), 2, "R2 is down"],
    ] as const) {
      const { files, run, objects, uploads } = bucket(failPart);
      await run(files.put(new Blob(["old"]), { id: "a" }));
      await expect(
        run(files.putStream(stream, { id: "a", maxBytes: 11 * MIB })),
      ).rejects.toThrow(message);
      expect(uploads.open).toBe(0);
      expect(Buffer.from(objects.get("acme/a")!.bytes).toString()).toBe("old");
    }
  });

  it("links inline only what is safe to show", async () => {
    const { files, run, links } = bucket();
    await run(files.put(new Blob([""], { type: "text/plain" }), { id: "a" }));
    await run(files.put(new Blob([""], { type: "text/html" }), { id: "b" }));
    for (const id of ["a", "b", "none"])
      await run(files.url(id, { disposition: "inline", expiresInMs: 1500 }));
    await run(files.url("a"));
    expect(links).toEqual([
      {
        key: "acme/a",
        expiresIn: 2,
        contentDisposition: "inline",
        contentType: "text/plain",
      },
      { key: "acme/b", expiresIn: 2, contentDisposition: "attachment" },
      { key: "acme/none", expiresIn: 2, contentDisposition: "attachment" },
      { key: "acme/a", expiresIn: 300, contentDisposition: "attachment" },
    ]);
  });
});
