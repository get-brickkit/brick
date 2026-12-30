// The package beside core: what turns the recorder on, what an app without it carries, what two copies do, and what
// the old option and a wrong `use` say.
import { afterAll, describe, expect, it, onTestFinished } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Context, Effect, Layer, Option, Schema, Tracer } from "effect";
import * as Brick from "../../core/src";
import { track } from "../../core/test/helpers";
import { recordSpans } from "../../core/test/record-spans";
import { telemetry } from "../src";
import { collector } from "./scenario";

// In this folder, so a copy and a bundle resolve core as the tests do.
const dir = mkdtempSync(join(import.meta.dir, ".package-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const silent = { requestLogging: false, docs: false } as const;
/** Nothing is sent before the stop, and nothing listens there. */
const unsent = () =>
  telemetry({
    otlp: {
      url: "http://127.0.0.1:1/v1/traces",
      resource: { serviceName: "test" },
      exportInterval: "1 minute",
    },
  });

/** The name of the span that each handler of an app with `options` runs in. */
async function spansOf(options: Partial<Brick.AppOptions>) {
  const service = Brick.Service("spans");
  service.action({
    name: "get",
    method: "GET",
    path: "/",
    // A generator handler has a span of its own, when spans are made at all.
    execute: function* () {
      const span = yield* Effect.option(Effect.currentSpan);
      return Option.isSome(span) ? span.value.name : "none";
    },
  });
  const app = track(
    Brick.App({ services: [service], ...silent, ...options }),
  ) as Brick.App;
  return (await app.fetch("http://localhost/api/spans")).text();
}

describe("unrecordedSpans: false", () => {
  const off = { unrecordedSpans: false } as const;

  it("makes no spans without the package, and all of them with it", async () => {
    expect(await spansOf(off)).toBe("none");
    expect(await spansOf({ ...off, use: [] })).toBe("none");
    expect(await spansOf({ ...off, use: [unsent()] })).toBe("spans.get");
  });

  it("keeps them for a Tracer of the app's own", async () => {
    const made: string[] = [];
    const layer = Layer.succeed(Tracer.Tracer)(
      Tracer.make({
        span: (options) => {
          made.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      }),
    );
    expect(await spansOf({ ...off, layer })).toBe("spans.get");
    expect(made).toContain("spans.get");
  });
});

describe("the ids of a request", () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const headers = {
    "x-request-id": "req_mine",
    "x-trace-id": "tr_mine",
    traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
  };

  async function answer(options: Partial<Brick.AppOptions>) {
    const service = Brick.Service("ids");
    service.action({
      name: "get",
      method: "GET",
      path: "/",
      execute: () => Effect.succeed(1),
    });
    const app = track(
      Brick.App({ services: [service], ...silent, ...options }),
    ) as Brick.App;
    const response = await app.fetch(
      new Request("http://localhost/api/ids", { headers }),
    );
    return response.headers;
  }

  it("are the same with the package and without, and a trace goes on", async () => {
    const without = await answer({});
    const traced = await answer({ use: [unsent()] });
    for (const name of ["x-request-id", "x-trace-id"])
      expect([without.get(name), traced.get(name)]).toEqual([
        headers[name as "x-trace-id"],
        headers[name as "x-trace-id"],
      ]);
    expect(traced.get("traceparent")).toStartWith(`00-${traceId}-`);
  });
});

describe("the recorder", () => {
  it("is on with the package, and off without it", () => {
    const app = (use?: readonly Brick.AppPart[]) =>
      track(Brick.App({ services: [], ...silent, ...(use && { use }) }));
    expect(app().definition.telemetry).toBe(false);
    expect(app([unsent()]).definition.telemetry).toBe(true);
  });

  it("is what the dashboard and `brick dev` turn on without it", async () => {
    onTestFinished(recordSpans());
    expect(await spansOf({ unrecordedSpans: false })).toBe("spans.get");
  });
});

describe("what Brick.App refuses", () => {
  const moved =
    "Brick: telemetry moved to a package. Run bun add @brickkit/telemetry, and write use: [telemetry({ otlp })]. Without `otlp`, take the option out.";

  it.each([true, false, null, { otlp: true }, {}])(
    "the old option, %p",
    (value) => {
      expect(() =>
        Brick.App({ services: [], telemetry: value } as never),
      ).toThrow(moved);
    },
  );

  it("two parts that export spans", () => {
    expect(() =>
      Brick.App({ services: [], use: [unsent(), unsent()] }),
    ).toThrow("Brick: two parts in `use` export the spans");
  });

  it("telemetry() without `otlp`", () => {
    for (const options of [undefined, {}, { otlp: false }])
      expect(() => telemetry(options as never)).toThrow(
        "Brick: telemetry() needs `otlp`",
      );
  });

  it.each([
    [["telemetry"], 'use[0] in Brick.App() is "telemetry", and no part'],
    [[{ otlp: true }], "use[0] in Brick.App() is an object with otlp"],
    [[undefined], "use[0] in Brick.App() is undefined"],
    [[telemetry], "use[0] in Brick.App() is the function telemetry"],
    [[{}], "use[0] in Brick.App() is an empty object"],
    [unsent(), "`use` in Brick.App() is an object with spans"],
  ])("in `use`, what is no part: %p", (use, message) => {
    expect(() => Brick.App({ services: [], use } as never)).toThrow(message);
  });

  it("in `use`, a service or a plugin, by its name", () => {
    const service = Brick.Service("billing");
    expect(() => Brick.App({ services: [], use: [service] } as never)).toThrow(
      'use[0] in Brick.App() is the object "billing"',
    );
  });
});

async function inputsOf(source: string) {
  const entry = join(dir, "app.ts");
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  // Relative to the folder the tests run in.
  return Object.keys(built.metafile!.inputs).map((file) => resolve(file));
}

describe("an app without the package", () => {
  const exporter = (file: string) => /observability\/.*Otlp/.test(file);

  it("has no exporter in its bundle", async () => {
    const without = await inputsOf(
      `import * as Brick from "@brickkit/core";
       export default Brick.App({ services: [Brick.Service("a")] });`,
    );
    expect(without.filter(exporter)).toEqual([]);
    expect(without.filter((file) => file.includes("core/src/"))).not.toEqual(
      [],
    );
    const withIt = await inputsOf(
      `import * as Brick from "@brickkit/core";
       import { telemetry } from "@brickkit/telemetry";
       export default Brick.App({ services: [], use: [telemetry({ otlp: true })] });`,
    );
    expect(withIt.filter(exporter)).not.toEqual([]);
    expect(withIt.filter((file) => file.includes("core/dist/"))).toEqual([]);
  });
});

/** A copy of core's source, and one of this package that is installed on it. */
async function copies() {
  const at = mkdtempSync(join(dir, "copy-"));
  const noConfig = (file: string) => !file.endsWith("tsconfig.json");
  cpSync(join(import.meta.dir, "../../core/src"), join(at, "core"), {
    recursive: true,
    filter: noConfig,
  });
  const src = join(at, "telemetry");
  cpSync(join(import.meta.dir, "../src"), src, {
    recursive: true,
    filter: noConfig,
  });
  for (const name of readdirSync(src))
    writeFileSync(
      join(src, name),
      readFileSync(join(src, name), "utf8").replaceAll(
        '"@brickkit/core/part"',
        '"../core/part-entry"',
      ),
    );
  return {
    core: (await import(join(at, "core/index.ts"))) as typeof Brick,
    other: (await import(join(src, "index.ts"))) as typeof import("../src"),
  };
}

describe("two copies", () => {
  class Echo extends Context.Service<Echo, string>()("test/telemetry/Echo") {}

  async function sends(Core: typeof Brick, declare: typeof telemetry) {
    const sink = collector();
    onTestFinished(() => sink.stop());
    const service = Core.Service("copy", { uses: [Echo] });
    service.action({
      name: "get",
      input: Schema.Struct({}),
      execute: () => Effect.service(Echo),
    });
    const app = Core.App({
      services: [service],
      ...silent,
      layer: Layer.succeed(Echo)("hi"),
      use: [
        declare({
          otlp: {
            url: sink.url,
            resource: { serviceName: "copy" },
            exportInterval: "1 minute",
          },
        }),
      ],
    });
    const response = await app.fetch(
      new Request("http://localhost/api/copy/get", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect([response.status, await response.clone().text()]).toEqual([
      200,
      "hi",
    ]);
    await app.stop();
    expect(sink.spans().map((span) => span.name)).toContain("action copy.get");
  }

  it("of the package, or of core, send as one does, and two exporters are refused", async () => {
    const { core, other } = await copies();
    expect(other.telemetry).not.toBe(telemetry);
    await sends(Brick, other.telemetry);
    await sends(core, telemetry);
    expect(() =>
      Brick.App({
        services: [],
        use: [unsent(), other.telemetry({ otlp: true })],
      }),
    ).toThrow("Brick: two parts in `use` export the spans");
  });
});
