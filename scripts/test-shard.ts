// Runs one CI shard of the root `bun run test` files, balanced by file times.
//
//   bun scripts/test-shard.ts <k> <n>
//
// Every shard of a run must split the files the same way, so the times come
// from scripts/test-timings.json in the repo, never from a cache. The split
// checks that the shards are disjoint and together hold every file, and the
// shard fails unless bun ran exactly its files.
//
// With TEST_SHARD_TIMINGS set, the times bun measured for the shard's files are
// written there, in the format of test-timings.json, so CI can keep them.
import { Glob } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The folders the root `test` script covers. */
const ROOTS = ["packages", "scripts"];
/** bun test's own test file names. */
const TEST_FILE = new Glob(
  "**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
);

/** CI runs these in the `node` job, which has the Nodes they need. */
const OWN_JOB = "packages/core/test/conformance/";

/** The files the shards share: what the root `test` script runs, less `OWN_JOB`. From the repo root. */
export function testFiles(): string[] {
  const files: string[] = [];
  for (const root of ROOTS)
    for (const path of TEST_FILE.scanSync({ cwd: root })) {
      const file = `${root}/${path}`;
      if (
        !path.split("/").includes("node_modules") &&
        !file.startsWith(OWN_JOB)
      )
        files.push(file);
    }
  return files.sort();
}

/**
 * `files` in `n` shards of near-equal total time: the slowest file first, onto
 * the lightest shard. A file with no recorded time counts as the median.
 */
export function split(
  files: string[],
  times: Record<string, number>,
  n: number,
): string[][] {
  const known = files.flatMap((f) => times[f] ?? []).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? 1;
  const cost = (file: string) => times[file] ?? median;
  const slowestFirst = [...files].sort(
    (a, b) => cost(b) - cost(a) || a.localeCompare(b),
  );
  const shards = Array.from({ length: n }, () => ({
    total: 0,
    files: [] as string[],
  }));
  for (const file of slowestFirst) {
    const lightest = shards.reduce((a, b) => (b.total < a.total ? b : a));
    lightest.files.push(file);
    lightest.total += cost(file);
  }
  const all = shards.flatMap((s) => s.files);
  if (all.length !== files.length || new Set(all).size !== files.length)
    throw new Error("the shards do not hold every file exactly once");
  return shards.map((s) => s.files.sort());
}

if (import.meta.main) {
  const [k, n] = process.argv.slice(2).map(Number);
  if (!(n! >= 1 && k! >= 1 && k! <= n!))
    throw new Error("usage: bun scripts/test-shard.ts <k> <n>");
  const times = JSON.parse(
    readFileSync(join(import.meta.dir, "test-timings.json"), "utf8"),
  ).files;
  const mine = split(testFiles(), times, n!)[k! - 1]!;
  // bun records the time of every file it ran here, which proves what ran.
  const temp = mkdtempSync(join(tmpdir(), "test-shard-"));
  process.once("exit", () => rmSync(temp, { recursive: true, force: true }));
  const ran = process.env.TEST_SHARD_TIMINGS || join(temp, "ran.json");
  // bun merges into a file it finds, so start from none.
  rmSync(ran, { force: true });
  const { exitCode } = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--parallel",
      // Bun's default is 5 seconds, too short for tests that start a compiler or a server on a busy runner.
      "--timeout=30000",
      `--timings=${ran}`,
      "--update-timings",
      ...mine.map((file) => `./${file}`),
    ],
    { stdio: ["inherit", "inherit", "inherit"] },
  );
  const recorded = Object.keys(JSON.parse(readFileSync(ran, "utf8")).files);
  const missed = mine.filter((file) => !recorded.includes(file));
  const extra = recorded.filter((file) => !mine.includes(file));
  if (missed.length || extra.length) {
    console.error(
      `shard ${k}/${n} did not run exactly its ${mine.length} files.\nmissed: ${missed.join(", ")}\nextra: ${extra.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(`shard ${k}/${n} ran all ${mine.length} of its files`);
  process.exit(exitCode);
}
