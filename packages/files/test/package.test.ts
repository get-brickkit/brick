// The package beside core: what an app without it carries, what an older app left, and what two copies of it do.
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import {
  cpSync,
  mkdirSync,
  renameSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Config, ConfigProvider, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as Brick from "../../core/src";
import { needsOf } from "../../core/src/host";
import { TestApp } from "../../core/src/testing";
import { track } from "../../core/test/helpers";
import { schedule, scheduleTable } from "../../schedules/src";
import { files, s3 } from "../src";
import stored from "./fixtures/stored-by-0.21.json";

// In this folder, so a copy and a bundle resolve core as the tests do.
const dir = mkdtempSync(join(import.meta.dir, ".package-test-"));
const folder = mkdtempSync(join(tmpdir(), "brick-files-package-"));
/** Another installed copy of the package. */
function secondCopy(): Promise<typeof import("../src")> {
  cpSync(join(import.meta.dir, "../src"), join(dir, "src"), {
    recursive: true,
    // Its `extends` is relative to where it was.
    filter: (file) => !file.endsWith("tsconfig.json"),
  });
  return import(join(dir, "src/index.ts"));
}
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

const silent = { requestLogging: false, docs: false } as const;
const text = (blob: Blob | undefined) => Effect.promise(() => blob!.text());

async function bundleOf(source: string) {
  const entry = join(dir, "app.ts");
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  return {
    // Relative to the folder the tests run in.
    inputs: Object.keys(built.metafile!.inputs).map((file) => resolve(file)),
    code: await built.outputs[0]!.text(),
  };
}

it("is not in the bundle of an app without files, nor is its route", async () => {
  const without = await bundleOf(
    `import * as Brick from "@brickkit/core";
     export default Brick.App({ services: [Brick.Service("a")] });`,
  );
  expect(
    without.inputs.filter((file) => /files\/(src|dist)\//.test(file)),
  ).toEqual([]);
  expect(
    without.inputs.filter((file) => file.includes("core/src/")),
  ).not.toEqual([]);
  expect(without.code).not.toContain("/_brick/files");
  const withThem = await bundleOf(
    `import * as Brick from "@brickkit/core";
     import { files, s3 } from "@brickkit/files";
     const a = files("a", { driver: s3({ local: ".files" }) });
     export default Brick.App({ services: [Brick.Service("a", { uses: [a] })] });`,
  );
  expect(withThem.inputs.filter((file) => file.includes("core/dist/"))).toEqual(
    [],
  );
  expect(withThem.code).toContain("/_brick/files");
});

describe("what 0.21 stored", () => {
  /**
   * The folder that 0.21 wrote, at the place whose digest its link holds. The
   * tests of another checkout use the same one: each file is put there whole,
   * and none is removed.
   */
  function left() {
    for (const [file, content] of Object.entries(stored.files)) {
      const path = join(stored.dir, file);
      mkdirSync(dirname(path), { recursive: true });
      const part = `${path}.${process.pid}`;
      writeFileSync(part, Buffer.from(content, "base64"));
      renameSync(part, path);
    }
  }

  it("is found by a name the unnamed storage did not have, and its signed link opens", async () => {
    left();
    // In 0.21: Brick.Storage({ driver: s3({ prefix: "files/", local }) }).
    const receipts = files("receipts", {
      driver: s3({ prefix: "files/", local: stored.dir }),
    });
    const service = Brick.Service("orders", { uses: [receipts] });
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const { fetch } = yield* TestApp;
        // Back to when 0.21 signed it: it expires 7 days later.
        yield* TestClock.setTime(0);
        const mine = receipts.in("acme", { ids: "key" });
        const read = yield* Effect.flatMap(mine.get("2026/receipt.txt"), text);
        const linked = yield* Effect.promise(() => fetch(stored.link));
        const headers = Object.fromEntries(linked.headers);
        const body = yield* Effect.promise(() => linked.text());
        const status = linked.status;
        yield* TestClock.adjust("8 days");
        const late = yield* Effect.promise(() => fetch(stored.link));
        return { read, status, body, headers, late: late.status };
      }).pipe(
        Effect.provide(TestApp.layer({ services: [service] })),
        Effect.provideService(receipts, receipts.driver!),
      ),
    );
    expect(answer).toMatchObject({
      read: "paid in 0.21",
      status: 200,
      body: "paid in 0.21",
      late: 403,
    });
    expect(answer.headers).toMatchObject({
      "content-disposition": `attachment; filename="receipt.txt"; filename*=UTF-8''receipt.txt`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    expect(answer.headers["content-type"]).toStartWith("text/plain");
  });
});

describe("an app with files", () => {
  it("has no events, and says nothing of an outbox", async () => {
    const receipts = files("receipts", { driver: s3({ local: folder }) });
    const database = Brick.Database("plain", {
      sqlite: ":memory:",
      tables: {},
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const app = track(
      Brick.App({
        services: [Brick.Service("orders", { database, uses: [receipts] })],
        ...silent,
      }),
    );
    try {
      await app.start();
      expect(app.events).toBeUndefined();
      expect(app.definition.events).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("tells a host what to place and which folders it keeps", () => {
    const hosted = files("hosted");
    const local = files("local", { driver: s3({ local: folder }) });
    const remote = files("remote", { driver: s3({ bucket: "b" }) });
    const service = Brick.Service("orders", { uses: [hosted, local, remote] });
    const needs = needsOf(Brick.App({ services: [service], ...silent }));
    expect(needs.files).toEqual([hosted]);
    expect(needs.localFiles).toEqual([{ name: "local", dir: folder }]);
  });

  it("runs schedules beside them", async () => {
    const receipts = files("receipts", { driver: s3({ local: folder }) });
    const database = Brick.Database("jobs", {
      sqlite: join(folder, "jobs.db"),
      tables: { schedules: scheduleTable("sqlite") },
    });
    const service = Brick.Service("jobs", { database, uses: [receipts] });
    const links: string[] = [];
    schedule(service, {
      name: "report",
      every: "1h",
      run: () =>
        Effect.gen(function* () {
          const mine = receipts.in("acme", { ids: "key" });
          yield* mine.put(new Blob(["report"]), { id: "report.txt" });
          links.push(yield* mine.url("report.txt"));
        }),
    });
    const app = track(
      Brick.App({
        services: [service],
        events: { dispatch: { timer: false } },
        ...silent,
      }),
    );
    await app.runPromise(Brick.syncSchema(database));
    expect(await app.events!.schedules!.drain()).toBe(1);
    const served = await app.fetch(new URL(links[0]!, "http://app"));
    expect(await served.text()).toBe("report");
  });

  it("shares one driver of the host's, given in the layer", async () => {
    const hosted = files("hosted");
    const service = Brick.Service("orders", { uses: [hosted] });
    const put = service.action({
      name: "put",
      execute: () => hosted.in("acme").put(new Blob(["x"])),
    });
    const app = track(
      Brick.App({
        services: [service],
        layer: Layer.succeed(hosted)(s3({ local: folder })),
        ...silent,
      }),
    );
    expect(await app.runPromise(put.run())).toMatchObject({ size: 1 });
  });
});

it("makes one part of two copies of the package", async () => {
  const other = await secondCopy();
  expect(other.files).not.toBe(files);
  const mine = files("mine", { driver: s3({ local: join(folder, "mine") }) });
  const theirs = other.files("theirs", {
    driver: other.s3({ local: join(folder, "theirs") }),
  });
  const service = Brick.Service("orders", { uses: [mine, theirs] });
  const links = service.action({
    name: "links",
    execute: function* () {
      const found: string[] = [];
      for (const each of [mine, theirs]) {
        const { id } = yield* each.in("acme").put(new Blob([each.name]));
        found.push(yield* each.in("acme").url(id));
      }
      return found;
    },
  });
  const app = track(Brick.App({ services: [service], ...silent }));
  const bodies = [];
  for (const link of await app.runPromise(links.run()))
    bodies.push(await (await app.fetch(new URL(link, "http://app"))).text());
  expect(bodies).toEqual(["mine", "theirs"]);
  expect(() =>
    Brick.App({
      services: [
        Brick.Service("twice", {
          uses: [mine, other.files("mine", { driver: mine.driver! })],
        }),
      ],
    }),
  ).toThrow('two files are named "mine"');
});

it("reads a Config from the app, also for a driver that another copy made", async () => {
  const other = await secondCopy();
  const receipts = files("configured", {
    driver: other.s3({
      bucket: Config.String("TWO_COPIES_BUCKET"),
      endpoint: "http://localhost:1",
      accessKeyId: "AK",
      secretAccessKey: "SK",
    }),
  });
  const service = Brick.Service("orders", { uses: [receipts] });
  const link = service.action({
    name: "link",
    execute: () => receipts.in("acme", { ids: "key" }).url("k"),
  });
  const app = track(
    Brick.App({
      services: [service],
      layer: ConfigProvider.layer(
        ConfigProvider.fromUnknown({ TWO_COPIES_BUCKET: "from-the-app" }),
      ),
      ...silent,
    }),
  );
  expect(await app.runPromise(link.run())).toContain("/from-the-app/");
});
