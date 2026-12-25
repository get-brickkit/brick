/**
 * Lets a release start only from a commit on main or beta whose newest CI and supply chain runs are green. A run by
 * hand starts from one of those branches, a pushed tag from any commit that one of them holds.
 */
const WORKFLOWS = ["ci.yml", "supply-chain.yml"];
const BRANCHES = ["main", "beta"];
// A run of a pull request does not count: a fork can change the workflow that it runs, and can name its branch main.
const TRUSTED_EVENTS = ["push", "schedule", "workflow_dispatch"];
const POLL_MS = Number(process.env.GATE_POLL_SECONDS ?? 10) * 1000;
const LIMIT_MS = Number(process.env.GATE_LIMIT_SECONDS ?? 1200) * 1000;
// GitHub needs a moment to start the runs of a new commit.
const POLLS_WITHOUT_A_RUN = 12;
const ERRORS_IN_A_ROW = 5;

type Run = {
  event: string;
  head_branch: string | null;
  run_number: number;
  status: string;
  conclusion: string | null;
  html_url: string;
};

const {
  GITHUB_API_URL: api,
  GITHUB_REF: ref = "",
  GITHUB_REPOSITORY: repo,
  GITHUB_SHA: sha,
  GH_TOKEN,
} = process.env;

function stop(reason: string): never {
  console.error(`::error title=The release did not start::${reason}`);
  process.exit(1);
}

async function github<A>(path: string): Promise<A> {
  const response = await fetch(`${api}/repos/${repo}/${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${GH_TOKEN}`,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`GitHub answered ${response.status} for ${path}`);
  return (await response.json()) as A;
}

/** Runs `read` until it answers, or GitHub has failed too often in a row. */
async function patiently<A>(read: () => Promise<A>): Promise<A> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const { message } = error as Error;
      if (attempt === ERRORS_IN_A_ROW)
        stop(`Could not read the state of the commit: ${message}.`);
      console.log(`Waiting for GitHub: ${message}`);
      await Bun.sleep(POLL_MS);
    }
  }
}

/** The branch holds the commit when the commit adds nothing to it. */
async function holds(branch: string) {
  const { status } = await patiently(() =>
    github<{ status: string }>(`compare/${branch}...${sha}?per_page=1`),
  );
  return status === "identical" || status === "behind";
}

async function newestRun(workflow: string): Promise<Run | undefined> {
  const { workflow_runs } = await patiently(() =>
    github<{ workflow_runs: Run[] }>(
      `actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=100`,
    ),
  );
  return workflow_runs
    .filter(
      (run) =>
        BRANCHES.includes(run.head_branch ?? "") &&
        TRUSTED_EVENTS.includes(run.event),
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
}

async function waitForGreen(workflow: string, deadline: number) {
  for (let polls = 1; ; polls++) {
    const run = await newestRun(workflow);
    if (run?.status === "completed") {
      if (run.conclusion === "success")
        return console.log(`${workflow} passed: ${run.html_url}`);
      stop(
        `${workflow} ended as "${run.conclusion}" for ${sha}: ${run.html_url} Fix it on the branch, or run its failed jobs again. Then start the release again.`,
      );
    }
    if (!run && polls >= POLLS_WITHOUT_A_RUN)
      stop(
        `${workflow} has no run on main or beta for ${sha}. When it is the newest commit of the branch, start one with "gh workflow run ${workflow} --ref <branch>", then start the release again. An older commit cannot get one: release from a newer commit.`,
      );
    const waitingFor = run
      ? `${run.html_url} (${run.status})`
      : `${workflow} to start`;
    if (Date.now() + POLL_MS > deadline)
      stop(
        `${workflow} was not done after ${Math.round(LIMIT_MS / 60_000)} minutes, still waiting for ${waitingFor}. Start the release again when it is.`,
      );
    console.log(`Waiting for ${waitingFor}`);
    await Bun.sleep(POLL_MS);
  }
}

if (ref.startsWith("refs/tags/")) {
  const held = await Promise.all(BRANCHES.map(holds));
  if (!held.includes(true))
    stop(
      `The tag ${ref.slice("refs/tags/".length)} is on ${sha}, which is not on main or beta.`,
    );
} else if (!BRANCHES.some((branch) => ref === `refs/heads/${branch}`))
  stop(`A release starts from main, beta or a tag, not from ${ref}.`);

const deadline = Date.now() + LIMIT_MS;
for (const workflow of WORKFLOWS) await waitForGreen(workflow, deadline);

export {};
