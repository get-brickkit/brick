/**
 * Fails on a known hole of severity high or critical in a package of bun.lock, and says whether the package reaches
 * the users of Brick. A smaller hole that reaches them is a warning.
 */
import {
  inRange,
  parseLock,
  reaches,
  splitId,
  type Reach,
} from "./lockfile.ts";

/** Holes we accept, by the id of the advisory, each with the reason and what would end it. */
const ACCEPTED: Record<string, string> = {};

type Advisory = {
  url: string;
  title: string;
  severity: string;
  vulnerable_versions: string;
};

const WHERE: Record<Reach, string> = {
  published: "npm installs it with a package of ours",
  build: "packages/* are built or tested with it",
  tooling: "only www, examples and tooling use it",
};

const audit = Bun.spawnSync([process.execPath, "audit", "--json"], {
  stderr: "inherit",
});
// It ends with an error both when it finds a hole and when it cannot ask: only the first prints JSON.
const holes = JSON.parse(audit.stdout.toString()) as Record<string, Advisory[]>;
const lock = parseLock(await Bun.file("bun.lock").text());

const accepted = new Set<string>();
let failed = false;
for (const [id, reach] of reaches(lock)) {
  const { name, version } = splitId(id);
  for (const { url, title, severity, vulnerable_versions } of holes[name] ??
    []) {
    if (!inRange(version, vulnerable_versions)) continue;
    const advisory = url.split("/").at(-1)!;
    const serious = severity === "high" || severity === "critical";
    const line = `${id} (${WHERE[reach]}) ${severity}: ${title.replace(/\s+/g, " ")} ${url}`;
    if (ACCEPTED[advisory]) {
      accepted.add(advisory);
      console.log(`Accepted, ${ACCEPTED[advisory]}: ${line}`);
    } else if (serious) {
      failed = true;
      console.log(`::error file=bun.lock::${line}`);
    } else if (reach === "published")
      console.log(`::warning file=bun.lock::${line}`);
    else console.log(line);
  }
}
for (const advisory of Object.keys(ACCEPTED))
  if (!accepted.has(advisory))
    console.log(
      `::warning file=scripts/ci/audit.ts::${advisory} is not found any more: remove it from ACCEPTED.`,
    );
if (failed) {
  console.log(
    'Update the package with "bun audit fix". When no fix exists, add the id of the advisory to ACCEPTED in scripts/ci/audit.ts, with the reason.',
  );
  process.exit(1);
}
