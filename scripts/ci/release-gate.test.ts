import { describe, expect, it } from "bun:test";
import { runScript } from "./run-script.ts";

describe.concurrent("the release gate", () => {
  const SHA = "a".repeat(40);
  const green = {
    event: "push",
    head_branch: "main",
    run_number: 1,
    status: "completed",
    conclusion: "success",
    html_url: "https://github.test/run/1",
  };
  type Run = Omit<typeof green, "conclusion"> & { conclusion: string | null };

  /**
   * Runs the gate against a GitHub that gives one answer per poll of ci.yml; the last one repeats. `on` names the
   * branches that hold the commit.
   */
  async function gate(
    ci: (Run[] | number)[],
    {
      env = {},
      supply = [green],
      on = [],
    }: { env?: Record<string, string>; supply?: Run[]; on?: string[] } = {},
  ) {
    let polls = 0;
    const github = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const compared = /\/compare\/(\w+)\.\.\.(\w+)$/.exec(url.pathname);
        if (compared) {
          expect(compared[2]).toBe(SHA);
          const status = on.includes(compared[1]!) ? "behind" : "diverged";
          return Response.json({ status });
        }
        expect(url.searchParams.get("head_sha")).toBe(SHA);
        if (url.pathname.includes("/supply-chain.yml/"))
          return Response.json({ workflow_runs: supply });
        const answer = ci[Math.min(polls++, ci.length - 1)]!;
        return typeof answer === "number"
          ? new Response("", { status: answer })
          : Response.json({ workflow_runs: answer });
      },
    });
    try {
      const result = await runScript("release-gate.ts", [], {
        env: {
          GITHUB_API_URL: github.url.origin,
          GITHUB_REF: "refs/heads/main",
          GITHUB_REPOSITORY: "o/r",
          GITHUB_SHA: SHA,
          GH_TOKEN: "t",
          GATE_POLL_SECONDS: "0.01",
          ...env,
        },
      });
      return { ...result, polls };
    } finally {
      await github.stop(true);
    }
  }

  it("opens when both workflows passed for the commit", async () => {
    const { code, text } = await gate([[green]]);
    expect(text).toContain("ci.yml passed");
    expect(text).toContain("supply-chain.yml passed");
    expect(code).toBe(0);
  });

  it("opens on main for a commit that passed on beta, as a release commit merged there did", async () => {
    const beta = { ...green, head_branch: "beta" };
    expect((await gate([[beta]], { supply: [beta] })).code).toBe(0);
  });

  it("opens for the release commit, whose runs the last release dispatched", async () => {
    const dispatched = { ...green, event: "workflow_dispatch" };
    const { code } = await gate([[dispatched]], { supply: [dispatched] });
    expect(code).toBe(0);
  });

  it("waits for a run that is not done, and through an error of GitHub", async () => {
    const running = { ...green, status: "in_progress", conclusion: null };
    const { code, polls } = await gate([
      [],
      [running],
      502,
      [running],
      [green],
    ]);
    expect({ code, polls }).toEqual({ code: 0, polls: 5 });
  });

  it("stops on a red run, names it, and does not wait", async () => {
    const { code, text, polls } = await gate([
      [{ ...green, conclusion: "failure" }],
    ]);
    expect({ code, polls }).toEqual({ code: 1, polls: 1 });
    expect(text).toContain('ci.yml ended as "failure"');
    expect(text).toContain(green.html_url);
  });

  it("stops on a red supply chain run", async () => {
    const { code, text } = await gate([[green]], {
      supply: [{ ...green, conclusion: "cancelled" }],
    });
    expect(code).toBe(1);
    expect(text).toContain('supply-chain.yml ended as "cancelled"');
  });

  it("goes by the newest run", async () => {
    const red = { ...green, run_number: 2, conclusion: "failure" };
    expect((await gate([[green, red]])).code).toBe(1);
  });

  it("does not count a run of a pull request, or of another branch", async () => {
    for (const run of [
      { ...green, event: "pull_request" },
      { ...green, head_branch: "fix" },
    ]) {
      const { code, text } = await gate([[run]]);
      expect(code).toBe(1);
      expect(text).toContain("ci.yml has no run on main or beta");
    }
  });

  it("stops at its limit, and when GitHub keeps failing", async () => {
    const running = { ...green, status: "queued", conclusion: null };
    const late = await gate([[running]], {
      env: { GATE_LIMIT_SECONDS: "0.05" },
    });
    expect(late.code).toBe(1);
    expect(late.text).toContain("still waiting for");
    const down = await gate([500]);
    expect(down.code).toBe(1);
    expect(down.text).toContain("GitHub answered 500");
  });

  it("opens for a tag on a green commit of main or beta", async () => {
    const env = { GITHUB_REF: "refs/tags/v1.2.3" };
    expect((await gate([[green]], { env, on: ["beta"] })).code).toBe(0);
  });

  it("refuses a tag on any other commit, whatever its runs say", async () => {
    const env = { GITHUB_REF: "refs/tags/v1.2.3" };
    const { code, text, polls } = await gate([[green]], { env });
    expect({ code, polls }).toEqual({ code: 1, polls: 0 });
    expect(text).toContain("The tag v1.2.3 is on");
    expect(text).toContain("which is not on main or beta");
  });

  it("refuses a tag on a red commit", async () => {
    const env = { GITHUB_REF: "refs/tags/v1.2.3" };
    const red = { ...green, conclusion: "failure" };
    expect((await gate([[red]], { env, on: ["main"] })).code).toBe(1);
  });

  it("refuses any other branch", async () => {
    const { code, text } = await gate([[green]], {
      env: { GITHUB_REF: "refs/heads/fix" },
    });
    expect(code).toBe(1);
    expect(text).toContain("A release starts from main, beta or a tag");
  });
});
