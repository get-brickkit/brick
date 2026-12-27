import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
type Job = {
  "runs-on": string;
  services?: Record<
    string,
    {
      image: string;
      env?: Record<string, string>;
      ports: string[];
      options: string;
    }
  >;
  env?: Record<string, string>;
  needs?: string | string[];
  if?: string;
  strategy?: { "fail-fast": boolean; matrix: { pkg: string } };
  steps: Step[];
};
const ROOT = join(import.meta.dir, "..");
const readWorkflow = async (
  name: string,
): Promise<{ jobs: Record<string, Job> }> =>
  Bun.YAML.parse(
    await Bun.file(join(ROOT, ".github/workflows", name)).text(),
  ) as { jobs: Record<string, Job> };
const workflow = await readWorkflow("publish-npm.yml");
const { prepare, validate, commit, publish, release } = workflow.jobs;
const waitForNpm = workflow.jobs["wait-for-npm"];
const MATRIX = "${{ fromJSON(needs.prepare.outputs.packages) }}";

// Read independently of scripts/published-packages.ts: every non-private package.
const PACKAGES: string[] = [];
for (const dir of (await readdir(join(ROOT, "packages"))).sort()) {
  const manifest = Bun.file(join(ROOT, "packages", dir, "package.json"));
  if ((await manifest.exists()) && (await manifest.json()).private !== true)
    PACKAGES.push(dir);
}

// The release packs with `npm pack`, which leaves `catalog:` and `workspace:` as they are.
test("what npm installs with a published package names a real version", async () => {
  for (const dir of PACKAGES) {
    const { dependencies, peerDependencies, optionalDependencies } =
      await Bun.file(join(ROOT, "packages", dir, "package.json")).json();
    for (const [name, version] of Object.entries({
      ...dependencies,
      ...optionalDependencies,
      ...peerDependencies,
    }))
      expect(`${dir}: ${name}@${version}`).not.toMatch(/@(catalog|workspace):/);
  }
});

test("the release matrix is every non-private package, in lockstep", async () => {
  const resolve = prepare!.steps.find(
    (step) => step.name === "Resolve candidate",
  );
  const dir = await mkdtemp(join(tmpdir(), "brick-release-workflow-"));
  try {
    const output = join(dir, "outputs");
    execFileSync("bash", ["-e", "-c", resolve!.run!], {
      cwd: ROOT,
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REF_TYPE: "branch" },
      stdio: "pipe",
    });
    const outputs = Object.fromEntries(
      (await Bun.file(output).text())
        .trim()
        .split("\n")
        .map((line) => line.split(/=(.*)/s).slice(0, 2)),
    );
    expect(JSON.parse(outputs.packages)).toEqual(PACKAGES);
    const { version } = await Bun.file(
      join(ROOT, "packages", PACKAGES[0]!, "package.json"),
    ).json();
    expect(outputs.tag).toBe(`v${version}`);
    const names = await Promise.all(
      PACKAGES.map(
        async (pkg) =>
          (await Bun.file(join(ROOT, "packages", pkg, "package.json")).json())
            .name,
      ),
    );
    expect(outputs.specs.split(" ")).toEqual(
      names.map((name) => `${name}@${version}`),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every package must build, typecheck, test, and pack before publishing, with the release commit last", () => {
  expect(validate!.strategy?.matrix.pkg).toBe(MATRIX);
  expect(validate!.strategy?.["fail-fast"]).toBe(false);
  const commands = validate!.steps.map((step) => step.run ?? "").join("\n");
  for (const command of [/\bbuild\b/, /\btypecheck\b/, /\btest\b/, /npm pack/])
    expect(commands).toMatch(command);
  // CI covers these on a pull request; a release must never skip them.
  for (const name of ["Typecheck package", "Test package"])
    expect(validate!.steps.find((step) => step.name === name)?.if).toBe(
      "github.event_name != 'pull_request'",
    );
  expect(commit!.needs).toContain("validate");
  expect(publish!.needs).toContain("validate");
  expect(publish!.needs).not.toContain("commit");
  expect(commit!.needs).toContain("publish");
  expect(commit!.if).not.toContain("always()");
  expect(publish!.if).not.toContain("always()");
  expect(release!.needs).toContain("publish");
});

test("every package is staged and committed with the others", () => {
  const manifests =
    prepare!.steps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    )?.with?.path ?? "";
  const patterns = manifests.split("\n").filter(Boolean);
  for (const pkg of PACKAGES)
    expect(
      patterns.some((pattern) =>
        new Bun.Glob(pattern).match(`packages/${pkg}/package.json`),
      ),
    ).toBe(true);
});

test("every published package has its own test script", async () => {
  for (const pkg of PACKAGES)
    expect([
      pkg,
      typeof (
        await Bun.file(join(ROOT, "packages", pkg, "package.json")).json()
      ).scripts?.test,
    ]).toEqual([pkg, "string"]);
});

test("release validation provides the database and broker required by core tests", async () => {
  const ci = await readWorkflow("ci.yml");
  expect(validate!.services).toEqual(ci.jobs.test!.services);
  expect(validate!.env).toEqual(ci.jobs.test!.env);
});

test("candidate preparation cannot commit or publish, and dry runs stop after validation", () => {
  const commands = prepare!.steps.map((step) => step.run ?? "").join("\n");
  expect(commands).toMatch(/bun run release .*--prepare/);
  expect(commands).not.toMatch(/git (commit|tag|push)|npm publish/);
  expect(commit!.if).toContain("inputs.dry_run != true");
  expect(publish!.if).toContain("inputs.dry_run != true");
  expect(commit!.if).toContain("github.event_name != 'pull_request'");
  expect(publish!.if).toContain("github.event_name != 'pull_request'");
  expect(
    prepare!.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
      ?.with?.ref,
  ).toBe("${{ github.sha }}");
});

test("publishing uses the exact checked tarballs without rerunning tests or builds", () => {
  const upload = validate!.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  const download = publish!.steps.find(
    (step) =>
      step.uses?.startsWith("actions/download-artifact@") &&
      step.with?.name === "package-${{ matrix.pkg }}",
  );
  expect(upload?.with?.name).toBe("package-${{ matrix.pkg }}");
  expect(download?.with?.name).toBe(upload?.with?.name);
  const commands = publish!.steps.map((step) => step.run ?? "").join("\n");
  expect(commands).toMatch(/npm publish \S*\.tgz/);
  expect(commands).not.toMatch(/bun (test|run build|install)/);
  expect(publish!.strategy?.matrix.pkg).toBe(MATRIX);
});

test("release jobs pin actions to commits, share CI's pins and Bun, and use an explicit Ubuntu runner", async () => {
  const ci = await readWorkflow("ci.yml");
  const ciUses = Object.values(ci.jobs).flatMap((job) =>
    job.steps.flatMap((step) => (step.uses ? [step.uses] : [])),
  );
  for (const job of Object.values(workflow.jobs)) {
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    for (const step of job.steps) {
      const action = step.uses?.split("@")[0];
      const ciPin = ciUses.find((uses) => uses.split("@")[0] === action);
      if (ciPin) expect(step.uses).toBe(ciPin);
      if (action === "oven-sh/setup-bun")
        expect(step.with?.["bun-version-file"]).toBe(".bun-version");
      // Pinned to a commit: these jobs hold the npm token and id-token: write.
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  }
});

test("a package publishes only after npm serves the @brickkit versions it depends on", async () => {
  const wait = publish!.steps.findIndex((step) =>
    step.name?.startsWith("Wait for the @brickkit packages"),
  );
  expect(wait).toBeGreaterThan(-1);
  expect(wait).toBeLessThan(
    publish!.steps.findIndex((step) => /npm publish/.test(step.run ?? "")),
  );
  const asked: string[] = [];
  const npm = Bun.serve({
    port: 0,
    fetch(request) {
      asked.push(new URL(request.url).pathname);
      return new Response(null, { status: asked.length === 1 ? 404 : 200 });
    },
  });
  const run = async (pkg: string) => {
    asked.length = 0;
    const child = Bun.spawn(["bash", "-e", "-c", publish!.steps[wait]!.run!], {
      cwd: join(ROOT, "packages", pkg),
      env: {
        ...process.env,
        GITHUB_WORKSPACE: ROOT,
        NPM_POLL_SECONDS: "0.01",
        NPM_REGISTRY: npm.url.origin,
        PACKAGE_VERSION: "1.2.3",
      },
      stdout: "ignore",
      stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
    return [...asked];
  };
  try {
    const core = "/@brickkit/core/-/core-1.2.3.tgz";
    // The CLI lists core as a peer, not a dependency. The first answer is a 404.
    expect(await run("cli")).toEqual([core, core]);
    expect(await run("core")).toEqual([]);
  } finally {
    await npm.stop(true);
  }
});

test("nothing announces a release before npm serves every package, and a second try only waits", () => {
  expect(waitForNpm!.needs).toEqual(["prepare", "publish"]);
  expect(waitForNpm!.if).toBe(publish!.if);
  expect(commit!.needs).toContain("wait-for-npm");
  expect(release!.needs).toContain("commit");
  const step = waitForNpm!.steps.at(-1)!;
  expect(step.run).toBe('node scripts/ci/wait-for-npm.ts "$SPECS"');
  expect(step.env).toEqual({ SPECS: "${{ needs.prepare.outputs.specs }}" });
});

test("a release reads its notes from the changelog before anything is published", () => {
  const names = prepare!.steps.map((step) => step.name);
  const notes = prepare!.steps.findIndex((step) =>
    step.run?.includes("scripts/changelog.ts"),
  );
  expect(notes).toBeGreaterThan(names.indexOf("Resolve candidate"));
  expect(prepare!.steps[notes]!.if).toBe("github.event_name != 'pull_request'");
  expect(publish!.needs).toContain("prepare");
  expect(release!.steps.map((step) => step.run ?? "").join("\n")).toContain(
    'scripts/changelog.ts "$tag"',
  );
});

test("every job of a release needs the gate, and none runs when it stops", () => {
  const { gate, ...later } = workflow.jobs;
  const needs = (name: string): string[] =>
    [workflow.jobs[name]!.needs ?? []].flat();
  const waitsForGate = (name: string): boolean =>
    needs(name).some((other) => other === "gate" || waitsForGate(other));
  for (const [name, job] of Object.entries(later)) {
    expect([name, waitsForGate(name)]).toEqual([name, true]);
    // These run a job although one that it needs failed or was skipped.
    expect(job.if ?? "").not.toMatch(/always\(|cancelled\(|failure\(/);
  }
  const script = gate!.steps.find((step) =>
    step.run?.includes("scripts/ci/release-gate.ts"),
  );
  // Not for a pull request, which publishes nothing. A dry run and a tag pass it too.
  expect(script?.if).toBe("github.event_name != 'pull_request'");
});

test("the release commit gets its own runs of the workflows that the gate reads", async () => {
  const dispatch = workflow.jobs["check-release-commit"]!.steps.map(
    (step) => step.run ?? "",
  ).join("\n");
  const gate = await Bun.file(join(ROOT, "scripts/ci/release-gate.ts")).text();
  const read = /const WORKFLOWS = (\[.*\]);/.exec(gate)![1]!;
  for (const name of JSON.parse(read) as string[]) {
    expect(dispatch).toContain(`gh workflow run ${name} `);
    expect(Object.keys((await readWorkflow(name)).jobs)).not.toBeEmpty();
  }
});
