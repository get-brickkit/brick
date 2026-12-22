import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, Effect, Layer, Stream } from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "brick-named-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const local = () => Brick.s3({ local: join(root, `store-${++dirs}`) });
let names = 0;
const uses = <const F extends ReturnType<typeof Brick.Files<any>>[]>(
  ...files: F
) => Brick.Service(`named_files_${++names}`, { files });

describe("Brick.Files", () => {
  it("keeps files by itself with a driver, and serves the links of a local one", async () => {
    const receipts = Brick.Files("receipts", { driver: local() });
    const orders = Brick.Service("named_files_links", { files: [receipts] });
    orders.action({
      name: "store",
      execute: function* () {
        const mine = receipts.in("acme", { ids: "key" });
        yield* mine.put(new Blob(["paid"], { type: "text/plain" }), {
          id: "2024/a.txt",
        });
        yield* mine.putStream(Stream.make(new TextEncoder().encode("bytes")), {
          id: "2024/b.txt",
          maxBytes: 10,
        });
        return {
          read: yield* Effect.promise(async () => "ok"),
          a: yield* Effect.flatMap(mine.get("2024/a.txt"), (blob) =>
            Effect.promise(() => blob!.text()),
          ),
          b: (yield* mine.get("2024/b.txt"))!.size,
          url: yield* mine.url("2024/a.txt", { disposition: "inline" }),
        };
      },
    });
    const app = track(Brick.App({ services: [orders], requestLogging: false }));
    const response = await app.fetch("http://app/api/named_files_links/store", {
      method: "POST",
    });
    const stored = (await response.json()) as Record<string, any>;
    expect(stored).toMatchObject({ a: "paid", b: 5 });
    const link = await app.fetch(new URL(stored.url, "http://app"));
    expect(await link.text()).toBe("paid");
    expect(link.headers.get("content-disposition")).toBe("inline");
  });

  it("runs on the driver its host provides, and refuses to start without one", async () => {
    const invoices = Brick.Files("invoices");
    const billing = Brick.Service("named_files_hosted", { files: [invoices] });
    const put = billing.action({
      name: "put",
      execute: () => invoices.in("acme").put(new Blob(["x"])),
    });
    expect(() =>
      (Brick.App({ services: [billing] }) as Brick.App).start(),
    ).toThrow();
    const app = track(
      Brick.App({
        services: [billing],
        layer: Layer.succeed(invoices.Driver)(local()),
      }),
    );
    await app.start();
    expect(await app.runPromise(put.run())).toMatchObject({ size: 1 });
  });

  it("names the files that nothing places", async () => {
    const invoices = Brick.Files("unplaced");
    const billing = Brick.Service("named_files_unplaced", {
      files: [invoices],
    });
    const app = track(
      Brick.App({ services: [billing], layer: Layer.empty }) as Brick.App,
    );
    await expect(app.start()).rejects.toThrow(
      'the driver of the files "unplaced"',
    );
  });

  it("refuses two files of one name, and lists the config of a driver at start", async () => {
    expect(() =>
      Brick.App({
        services: [
          uses(Brick.Files("same", { driver: local() }) as any),
          uses(Brick.Files("same", { driver: local() }) as any),
        ],
      }),
    ).toThrow('two files are named "same"');
    const app = track(
      Brick.App({
        services: [
          uses(
            Brick.Files("configured", {
              driver: Brick.s3({ bucket: Config.String("NAMED_FILES_BUCKET") }),
            }) as any,
          ),
        ],
      }) as Brick.App,
    );
    await expect(app.start()).rejects.toThrow("NAMED_FILES_BUCKET");
  });

  it("checks the tenant and the ids at the call", () => {
    const files = Brick.Files("checked", { driver: local() });
    expect(() => files.in("..")).toThrow("tenant");
    expect(() => files.in("a", { ids: "path" as never })).toThrow("ids");
  });
});
