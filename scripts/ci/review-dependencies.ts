/**
 * Reviews what a change adds to bun.lock, against the base given as the first argument (default: the first parent).
 * Errors stop the pull request. Warnings are for the person who reviews it.
 */
import { $ } from "bun";
import { posix } from "node:path";
import {
  isOurs,
  parseLock,
  reaches,
  splitId,
  type Lock,
  type Reach,
} from "./lockfile.ts";

/** Licences that fit MIT, also for code that a published package carries or installs. */
const LICENCES = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  // Copyleft per file: using the package unchanged asks nothing of Brick or its users. Lightning CSS has it.
  "MPL-2.0",
  // Fonts, which the dashboard and the site carry unchanged.
  "OFL-1.1",
  "Python-2.0",
  "Unlicense",
  "Zlib",
]);
/** Fit only for what never leaves the repository: the image library, the diagrams and the browser data of the site. */
const TOOLING_LICENCES = new Set(["CC-BY-4.0", "EPL-2.0", "LGPL-3.0-or-later"]);
/** Packages whose package.json does not name their licence as SPDX does: what it says, and what the licence is. */
const LICENCE_EXCEPTIONS: Record<string, { says: string; is: string }> = {
  "@effect/wa-sqlite": { says: "none", is: "MIT" },
  "@pierre/highlights": { says: "apache-2.0", is: "Apache-2.0" },
  geist: { says: "SIL OPEN FONT LICENSE", is: "OFL-1.1" },
  khroma: { says: "none", is: "MIT" },
};
/** Packages allowed in spite of a rule, by name: the address of the one, the reason of the other. */
const EXCEPTIONS: Record<"source" | "installScript", Record<string, string>> = {
  // Previews by the Effect team, which are not on npm yet.
  source: {
    "@effect/ui": "https://pkg.pr.new/Effect-TS/ui/@effect/ui@",
    "@effect/ui-kit": "https://pkg.pr.new/Effect-TS/ui/@effect/ui-kit@",
  },
  installScript: {},
};

/** The files that say what the checks of supply-chain.yml let through, as git paths. */
const RULES = [
  ".github/workflows/supply-chain.yml",
  ".github/actionlint.y*ml",
  ".github/zizmor.y*ml",
  ".gitleaks.toml",
  ".gitleaksignore",
  "bunfig.toml",
  "scripts/ci",
  ":(exclude)scripts/ci/*.test.ts",
];

type Manifest = {
  publishConfig?: Record<string, unknown>;
  trustedDependencies?: string[];
  patchedDependencies?: Record<string, string>;
};
type Bunfig = {
  install?: {
    minimumReleaseAge?: number;
    minimumReleaseAgeExcludes?: string[];
    registry?: unknown;
    scopes?: unknown;
  };
};
type Published = {
  time: Record<string, string>;
  versions?: Record<
    string,
    | {
        license?: unknown;
        licenses?: unknown;
        scripts?: Record<string, string>;
        dist?: { integrity?: string };
      }
    | undefined
  >;
};

const base = process.argv[2] ?? "HEAD^1";
// Only the tests give another one. Not from the environment: a pull request can set that in an .env file.
const registry = process.argv[3] ?? "https://registry.npmjs.org";

let failed = false;
// Text from the registry, or a file name, could hold a line that GitHub reads as a command.
const clean = (text: string) =>
  text.replace(/[^\x20-\x7e]/g, " ").replaceAll("%", "%25");
const report = (level: "error" | "warning", file: string, text: string) => {
  if (level === "error") failed = true;
  const name = clean(file).replaceAll(":", "%3A").replaceAll(",", "%2C");
  console.log(`::${level} file=${name}::${clean(text)}`);
};

/** An SPDX expression fits when one side of an OR does, or every side of an AND. A mix of both needs a person. */
function licenceFits(expression: string, reach: Reach) {
  const fits = (one: string) =>
    LICENCES.has(one) || (reach === "tooling" && TOOLING_LICENCES.has(one));
  const plain = expression.replace(/[()]/g, "").trim();
  const either = plain.split(/\s+OR\s+/);
  const all = plain.split(/\s+AND\s+/);
  if (either.length > 1 && all.length > 1) return false;
  return either.length > 1 ? either.some(fits) : all.every(fits);
}
const licenceOf = ({
  license,
  licenses,
}: {
  license?: unknown;
  licenses?: unknown;
}) => {
  const names = [license ?? licenses ?? []]
    .flat()
    .map((l) =>
      typeof l === "string" ? l : String((l as { type?: unknown })?.type),
    );
  return names.join(" OR ") || "none";
};

async function published(name: string): Promise<Published> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${registry}/${encodeURIComponent(name)}`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 404) return { time: {}, versions: {} };
      if (!response.ok) throw new Error(`status ${response.status}`);
      return (await response.json()) as Published;
    } catch (error) {
      if (attempt === 3)
        throw new Error(
          `The registry did not answer for ${name}: ${(error as Error).message}`,
        );
    }
    await Bun.sleep(attempt * 1000);
  }
}

/** A file as it was at the base, or nothing when the base has none. */
const atBase = (path: string) =>
  $`git show ${`${base}:${path}`}`.quiet().nothrow().text();
/** The files under the given git paths that differ from the base. */
async function changed(...paths: string[]) {
  const names =
    await $`git diff --name-only --no-renames -z ${base} HEAD -- ${paths}`
      .quiet()
      .text();
  return names.split("\0").filter(Boolean);
}
/** Every file of this name in the repository. */
async function tracked(name: string) {
  const names = await $`git ls-files -z -- ${`:(glob)**/${name}`}`
    .quiet()
    .text();
  return names.split("\0").filter(Boolean);
}

const packagesOf = (lock: Lock) =>
  Object.values(lock.packages ?? {}).filter(([id]) => !isOurs(id));
const before = parseLock(
  await $`git show ${`${base}:bun.lock`}`.quiet().text(),
);
const after = parseLock(await Bun.file("bun.lock").text());
const manifest = (await Bun.file("package.json").json()) as Manifest;
const { install = {} } = Bun.TOML.parse(
  await Bun.file("bunfig.toml").text(),
) as Bunfig;
const { install: installBefore = {} } = Bun.TOML.parse(
  await atBase("bunfig.toml"),
) as Bunfig;
const minAge = install.minimumReleaseAge;
if (!minAge) throw new Error("bunfig.toml sets no minimumReleaseAge");

const checksums = new Map(
  packagesOf(before).map((entry) => [entry[0], entry.at(-1)]),
);
const reach = reaches(after);
const reachBefore = reaches(before);
const CLOSENESS: Record<Reach, number> = { tooling: 0, build: 1, published: 2 };
/** The closest reach that the package had before, in this version or else in any. None for a new package. */
function reachedBefore(id: string): Reach | undefined {
  const others = [...reachBefore].filter(
    ([other]) => splitId(other).name === splitId(id).name,
  );
  return (
    reachBefore.get(id) ??
    others
      .map(([, at]) => at)
      .sort((a, b) => CLOSENESS[b] - CLOSENESS[a])
      .at(0)
  );
}
/** Known, but now closer to the users of Brick: other rules hold for it. */
const promoted = (id: string) => {
  const was = reachedBefore(id);
  return was !== undefined && CLOSENESS[reach.get(id)!] > CLOSENESS[was];
};

const foreign = new Set<string>();
for (const entry of packagesOf(after)) {
  const [id, source] = entry;
  const { name, version } = splitId(id);
  if (source !== "" || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) {
    foreign.add(id);
    const address = EXCEPTIONS.source[name];
    // The address must name a commit.
    if (
      !address ||
      !version.startsWith(address) ||
      !/^[0-9a-f]{40}$/.test(version.slice(address.length))
    )
      report("error", "bun.lock", `${id} does not come from the npm registry.`);
  }
  if (!String(entry.at(-1)).startsWith("sha512-"))
    report("error", "bun.lock", `${id} has no checksum.`);
  if (checksums.has(id) && checksums.get(id) !== entry.at(-1))
    report(
      "error",
      "bun.lock",
      `${id} has another checksum than before, with the same version.`,
    );
}

const locked = Map.groupBy(packagesOf(after), ([id]) => id);
const added = [...reach.keys()]
  .filter((id) => !checksums.has(id) || promoted(id))
  .sort();
const rows = await Promise.all(
  added.map(async (id) => {
    const { name, version } = splitId(id);
    const at = reach.get(id)!;
    if (foreign.has(id)) {
      report(
        "warning",
        "bun.lock",
        checksums.has(id)
          ? `${name}, from outside npm, was ${reachedBefore(id)} and is now ${at}.`
          : `${id} is new code from outside npm.`,
      );
      return `| ${clean(id)} | ${at} | ? | ? | not from npm |`;
    }
    const { time, versions } = await published(name);
    // A package whose every version was taken back has no list of them.
    const release = versions?.[version];
    const releasedAt = Date.parse(time[version] ?? "");
    if (!release || Number.isNaN(releasedAt)) {
      report("error", "bun.lock", `${id} is not on the npm registry.`);
      return `| ${clean(id)} | ${at} | ? | ? | not on npm |`;
    }

    const notes: string[] = [];
    // The same id can be in the lockfile more than once, each time with a checksum of its own.
    const checksum = release.dist?.integrity ?? "none";
    if (locked.get(id)!.some((entry) => entry.at(-1) !== checksum)) {
      notes.push("checksum");
      report(
        "error",
        "bun.lock",
        `${id} has another checksum than on the npm registry, so it is other code.`,
      );
    }
    const ageSeconds = (Date.now() - releasedAt) / 1000;
    const days = (ageSeconds / 86_400).toFixed(1);
    if (
      ageSeconds < minAge &&
      !install.minimumReleaseAgeExcludes?.includes(name)
    ) {
      notes.push("too recent");
      report(
        "error",
        "bun.lock",
        `${id} was published ${days} days ago. Versions wait ${minAge / 86_400} days: use an older one, or add the package to minimumReleaseAgeExcludes in bunfig.toml with a reason.`,
      );
    }
    const declared = licenceOf(release);
    const known = LICENCE_EXCEPTIONS[name];
    const licence = known?.says === declared ? known.is : declared;
    if (!licenceFits(licence, at)) {
      notes.push("licence");
      report(
        "error",
        "bun.lock",
        `${id} (${at}) has the licence "${licence}", which is not on the list that fits in scripts/ci/review-dependencies.ts.`,
      );
    }
    if (
      ["preinstall", "install", "postinstall"].some((s) => release.scripts?.[s])
    ) {
      notes.push("install script");
      report(
        "warning",
        "bun.lock",
        at === "published"
          ? `${id} has an install script. Bun does not run it here, but npm runs it for the users of Brick.`
          : `${id} has an install script. Bun does not run it.`,
      );
    }
    if (!reachedBefore(id)) {
      notes.push("new package");
      report("warning", "bun.lock", `${name} (${at}) is a new package.`);
    } else if (promoted(id)) {
      notes.push(`was ${reachedBefore(id)}`);
      report(
        "warning",
        "bun.lock",
        `${name} was ${reachedBefore(id)} and is now ${at}.`,
      );
    }
    return `| ${clean(id)} | ${at} | ${clean(licence)} | ${days} | ${notes.join(", ")} |`;
  }),
);

// Bun obeys the list of every workspace, and a frozen install does not notice one that bun.lock lacks.
const manifests = await Promise.all(
  Object.keys(after.workspaces ?? {}).map(async (path) => {
    const file = posix.join(path, "package.json");
    return { file, ...((await Bun.file(file).json()) as Manifest) };
  }),
);
if (!manifest.trustedDependencies)
  report(
    "error",
    "package.json",
    "trustedDependencies is missing. Without it Bun runs the install scripts of its own list of packages.",
  );
for (const { file, trustedDependencies = [] } of manifests)
  for (const name of trustedDependencies)
    if (!Object.hasOwn(EXCEPTIONS.installScript, name))
      report(
        "error",
        file,
        `${name} may run its install script. Give the reason in scripts/ci/review-dependencies.ts.`,
      );

// Everything comes from npm and goes to npm, so no file has a reason to name a registry.
for (const path of await tracked(".npmrc"))
  report(
    "error",
    path,
    "An .npmrc can send Bun and npm to another registry. Settings of Bun go in bunfig.toml.",
  );
for (const path of (
  await $`git ls-files -z -- ${":(glob).env*"}`.quiet().text()
)
  .split("\0")
  .filter(Boolean))
  report(
    "error",
    path,
    "Bun reads this file before every command, and it can name another registry.",
  );
for (const path of await tracked("bunfig.toml")) {
  const { install: own } = Bun.TOML.parse(
    await Bun.file(path).text(),
  ) as Bunfig;
  if (own?.registry !== undefined || own?.scopes !== undefined)
    report("error", path, "This names a registry. Packages come from npm.");
}
for (const { file, publishConfig } of manifests)
  // "registry", or one of a scope: "@brickkit:registry".
  if (
    Object.keys(publishConfig ?? {}).some((key) => /(^|:)registry$/.test(key))
  )
    report(
      "error",
      file,
      "publishConfig names a registry. Packages go to npm.",
    );

// Every rule that this pull request makes weaker for the ones after it.
if (minAge < (installBefore.minimumReleaseAge ?? 0))
  report(
    "warning",
    "bunfig.toml",
    `New versions wait ${minAge} seconds now. Before, they waited ${installBefore.minimumReleaseAge}.`,
  );
const early = (install.minimumReleaseAgeExcludes ?? []).filter(
  (name) => !installBefore.minimumReleaseAgeExcludes?.includes(name),
);
if (early.length)
  report(
    "warning",
    "bunfig.toml",
    `New versions no longer wait for: ${early.join(", ")}.`,
  );
const AUDIT = "scripts/ci/audit.ts";
const advisories = (text: string) => new Set(text.match(/GHSA(-\w{4}){3}/g));
const accepted = advisories(
  await $`git show ${`HEAD:${AUDIT}`}`.quiet().nothrow().text(),
).difference(advisories(await atBase(AUDIT)));
if (accepted.size)
  report(
    "warning",
    AUDIT,
    `The audit no longer fails on: ${[...accepted].join(", ")}.`,
  );
for (const path of await changed(...RULES))
  report(
    "warning",
    path,
    "This file holds rules of these checks. Look for one that is weaker now.",
  );

const patched = Object.values(manifest.patchedDependencies ?? {});
const patches = await changed("patches", ...patched);
for (const path of patches)
  report(
    "warning",
    path,
    "This patch changes the code of a dependency. Read it like source code.",
  );

const summary = [
  `Packages added, updated or moved: ${added.length}. Patches changed: ${patches.length}.`,
  ...(rows.length
    ? [
        "",
        "| Package | Reaches | Licence | Days old | Notes |",
        "| --- | --- | --- | --- | --- |",
      ]
    : []),
  ...rows,
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY)
  await Bun.write(process.env.GITHUB_STEP_SUMMARY, summary);
if (failed) process.exit(1);
