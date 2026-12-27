/**
 * Waits until npm serves the tarball of every package it is given, as "<name>@<version> <name>@<version>". npm lists a
 * version some minutes before that, so `npm view` finds packages that nobody can install yet.
 *
 * It only reads. The publish job runs it with Node, so it uses nothing of Bun.
 */
import { setTimeout as sleep } from "node:timers/promises";

const REGISTRY = process.env.NPM_REGISTRY ?? "https://registry.npmjs.org";
const POLL_MS = Number(process.env.NPM_POLL_SECONDS ?? 10) * 1000;
// For 0.19.0 npm took about 7 minutes.
const LIMIT_MS = Number(process.env.NPM_LIMIT_SECONDS ?? 1200) * 1000;

function stop(reason: string): never {
  console.error(`::error title=npm does not serve the release yet::${reason}`);
  process.exit(1);
}

function tarball(spec: string): string {
  const [, name, file, version] =
    /^((?:@[^@/]+\/)?([^@/]+))@([^@/]+)$/.exec(spec) ?? [];
  if (!name) stop(`"${spec}" is not <name>@<version>.`);
  return `${REGISTRY}/${name}/-/${file}-${version}.tgz`;
}

/** What npm answers for the tarball: a status, or why there is none. */
async function ask(url: string): Promise<number | string> {
  try {
    const { status } = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(30_000),
    });
    return status;
  } catch (error) {
    const { message, cause } = error as Error;
    return cause instanceof Error ? `${message}: ${cause.message}` : message;
  }
}

const specs = (process.argv[2] ?? "").split(" ").filter(Boolean);
if (specs.length === 0) stop("No package to wait for was given.");
let missing = specs.map((spec) => ({ spec, url: tarball(spec) }));

const deadline = Date.now() + LIMIT_MS;
for (;;) {
  const answers = await Promise.all(
    missing.map(async (item) => ({ ...item, answer: await ask(item.url) })),
  );
  for (const { url, answer } of answers)
    if (answer === 200) console.log(`npm serves ${url}`);
  const waiting = answers.filter(({ answer }) => answer !== 200);
  if (waiting.length === 0) break;
  const list = waiting
    .map(({ spec, answer }) => `${spec} (${answer})`)
    .join(", ");
  if (Date.now() + POLL_MS > deadline)
    stop(
      `After ${Math.round(LIMIT_MS / 60_000)} minutes npm still does not serve the tarball of ${list}. Open this run later and choose "Re-run failed jobs": it waits again, publishes nothing twice and keeps the version. Do not start a new release.`,
    );
  console.log(`Waiting for the tarball of ${list}`);
  missing = waiting;
  await sleep(POLL_MS);
}
