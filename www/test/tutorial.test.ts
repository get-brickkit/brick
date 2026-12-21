// The lever for the tutorial: every lesson is run in the built worker, so a lesson cannot drift from the framework.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseLessons } from "../src/lib/tutorial";
import type {
  CheckResult,
  Files,
  FromWorker,
  ToWorker,
} from "../src/tutorial/protocol";
import { buildRuntime } from "../tutorial-runtime/build";

const root = join(import.meta.dir, "..");
const lessons = parseLessons(
  Object.fromEntries(
    [
      ...new Bun.Glob("content/tutorial/**/*.{md,ts}").scanSync({ cwd: root }),
    ].map((file) => [`/${file}`, readFileSync(join(root, file), "utf8")]),
  ),
);

let outdir: string;
beforeAll(async () => {
  outdir = mkdtempSync(join(tmpdir(), "brick-tutorial-"));
  await buildRuntime(outdir);
}, 60_000);
afterAll(() => rmSync(outdir, { recursive: true, force: true }));

type Without<T> = T extends unknown ? Omit<T, "id"> : never;
type Reply<T extends FromWorker["type"]> = Extract<FromWorker, { type: T }>;

/** One fresh worker, as the page starts one on every run. */
async function run(files: Files, checks: string) {
  const worker = new Worker(pathToFileURL(join(outdir, "worker.js")).href, {
    type: "module",
    preload: join(import.meta.dir, "fixtures/no-node-globals.ts"),
  });
  const waiting = new Map<number, (message: FromWorker) => void>();
  const ready = Promise.withResolvers<void>();
  worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (data.type === "ready") ready.resolve();
    else if ("id" in data) waiting.get(data.id)?.(data);
  };
  worker.onerror = (event) => ready.reject(new Error(event.message));
  let next = 0;
  const call = (message: Without<ToWorker>) =>
    new Promise<FromWorker>((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      worker.postMessage({ ...message, id });
    });
  try {
    await ready.promise;
    const loaded = await call({ type: "load", files });
    if (loaded.type === "error") return { loaded };
    const checked = await call({ type: "check", checks });
    return { loaded, checked };
  } finally {
    worker.terminate();
  }
}

const failures = (results: readonly CheckResult[]) =>
  results.flatMap((result) =>
    result.ok ? [] : [`${result.title}: ${result.message}`],
  );

test("the tutorial has lessons", () => {
  expect(lessons.length).toBeGreaterThan(0);
});

describe.each(lessons.map((lesson) => [lesson.slug, lesson] as const))(
  "lesson %s",
  (_slug, lesson) => {
    test("starts from files the solution also has", () => {
      expect(Object.keys(lesson.solution)).toEqual(
        expect.arrayContaining(Object.keys(lesson.start)),
      );
      expect(Object.keys(lesson.start)).toContain("src/app.ts");
      expect(lesson.start).not.toEqual(lesson.solution);
      expect(lesson.checks).not.toBe("");
    });

    test("the solution loads and passes every check", async () => {
      const { loaded, checked } = await run(lesson.solution, lesson.checks);
      expect(loaded.type === "error" ? loaded.message : "").toBe("");
      const results = (checked as Reply<"checked">).results;
      expect(results.length).toBeGreaterThan(0);
      expect(failures(results)).toEqual([]);
    }, 30_000);

    test("the start files load and fail at least one check", async () => {
      const { loaded, checked } = await run(lesson.start, lesson.checks);
      expect(loaded.type === "error" ? loaded.message : "").toBe("");
      expect(
        failures((checked as Reply<"checked">).results).length,
      ).toBeGreaterThan(0);
    }, 30_000);
  },
);

const withApp = (extra: string) =>
  `import * as Brick from "@brickkit/core";\n${extra}\nexport default Brick.App({ services: [] });\n`;

test("a default import between the learner's files gives the default export", async () => {
  const { loaded } = await run(
    {
      "src/name.ts": `export default "notes";\n`,
      "src/app.ts": withApp(
        `import name from "./name";\nif (name !== "notes") throw new Error("got " + JSON.stringify(name));`,
      ),
    },
    "",
  );
  expect(loaded.type === "error" ? loaded.message : "").toBe("");
}, 30_000);

test("an import outside the project is not found, even one named like an Object key", async () => {
  const { loaded } = await run(
    {
      "src/app.ts": withApp(
        `import * as x from "../../constructor";\nconsole.log(x);`,
      ),
    },
    "",
  );
  expect(loaded.type === "error" ? loaded.message : "").toContain(
    'Cannot find "../../constructor"',
  );
}, 30_000);
