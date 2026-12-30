import { afterAll, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI,
  capture,
  freePort,
  runCli,
  runsIf,
  tempProject,
  waitFor,
} from "./helpers";

// The dashboard in a real browser: every page, and each kind of control once.
// `Bun.WebView` drives the Chrome or Chromium of the machine. It also finds the
// one that Playwright downloads, and `BUN_CHROME_PATH` names another.

// A workflow and a schedule, because the sidebar hides those pages without one.
const APP = `import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { schedule, scheduleTable } from "@brickkit/schedules";
import { durable, WorkflowEngine, workflowEngine } from "@brickkit/workflows";

const database = Brick.Database("main", {
  sqlite: "app.db",
  tables: {
    outbox: Brick.outboxTable("sqlite"),
    schedules: scheduleTable("sqlite"),
  },
});
const demo = Brick.Service("demo", {
  database,
  uses: [WorkflowEngine.WorkflowEngine],
  events: { echoed: Schema.Struct({ text: Schema.String }) },
});
demo.action({
  name: "echo",
  method: "POST",
  input: Schema.Struct({ text: Schema.String }),
  execute: function* ({ input }) {
    yield* Effect.log("echo " + input.text);
    yield* Brick.emitEvent(demo.events.echoed, { text: input.text });
    return { text: input.text };
  },
});
demo.action({
  name: "fail",
  method: "POST",
  execute: () => Effect.die(new Error("boom")),
});
demo.listener({
  name: "follow-up",
  on: demo.events.echoed,
  run: durable(() => Effect.log("followed up")),
});
schedule(demo, { name: "tick", every: "1h", run: () => Effect.log("tick") });

export default Brick.App({
  services: [demo],
  layer: workflowEngine(database),
  documentation: "../docs",
});
`;

/** The pages, and what each shows of the app above. */
const PAGES = {
  overview: "Service graph",
  requests: "/api/demo/echo",
  logs: "echo hi",
  apis: "/api/demo/echo",
  docs: "Hello from the docs folder.",
  workflows: "BrickListener/follow-up",
  schedules: "every 1h",
  errors: "boom",
  reloads: "Generation 1",
};

/** Whether the choice with this text is the chosen one of its group. */
const chosen = (text: string) =>
  `[...document.querySelectorAll('[role="radio"][aria-checked="true"]')].some((e) => e.textContent.trim() === ${JSON.stringify(text)})`;

/** What went wrong in the page, which fails the test. */
const problems: string[] = [];

/** A blank page of a new browser, or undefined when the machine has none. */
function openBrowser() {
  try {
    return new Bun.WebView({
      width: 1400,
      height: 900,
      // `url: false`: never the browser that someone has open.
      backend: { type: "chrome", url: false },
      console: (type, ...args) => {
        if (type === "error" || type === "assert")
          problems.push(`console.${type}: ${Bun.inspect(args)}`);
      },
    });
  } catch (error) {
    if (process.env.CI) throw error;
    return undefined;
  }
}

const view = openBrowser();
afterAll(() => view?.close());

test.skipIf(!runsIf(view !== undefined, "no Chrome or Chromium is installed"))(
  "every page of the dashboard and its controls work in a browser",
  async () => {
    const browser = view!;
    const directory = await tempProject("dashboard-browser");
    const entry = join(directory, "src/main.ts");
    await mkdir(join(directory, "src"));
    await mkdir(join(directory, "docs"));
    await writeFile(entry, APP);
    await writeFile(
      join(directory, "docs/index.mdx"),
      "---\ntitle: Demo docs\n---\n\nHello from the docs folder.\n",
    );
    const pushed = await runCli(["db", "push", entry], { cwd: directory });
    expect(pushed.stdout).toContain("applied");
    const [port, dashboardPort] = [freePort(), freePort()];
    const child = Bun.spawn(
      [
        process.execPath,
        CLI,
        "dev",
        entry,
        "--port",
        String(port),
        "--dashboard-port",
        String(dashboardPort),
      ],
      { cwd: directory, stdout: "pipe", stderr: "pipe" },
    );
    const output = capture(child);
    const dashboard = `http://127.0.0.1:${dashboardPort}`;

    /** Waits until `expression` holds in the page, and says what the page showed when it never does. */
    const shows = async (expression: string) => {
      await waitFor(
        () => browser.evaluate(`Boolean(${expression})`),
        15_000,
      ).catch(async () => {
        const text = await browser.evaluate("document.body.innerText");
        throw new Error(
          `The page never had: ${expression}\nProblems: ${problems.join("\n")}\nIt showed:\n${text}`,
        );
      });
    };
    /** Clicks the first `selector` with this text, once it is there. */
    const clickText = async (selector: string, text: string) => {
      const found = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`;
      await shows(found);
      await browser.evaluate(`${found}.setAttribute("data-click", "")`);
      await browser.click("[data-click]");
      await browser.evaluate(
        `document.querySelector("[data-click]")?.removeAttribute("data-click")`,
      );
    };

    try {
      const post = (action: string, body: object) =>
        fetch(`http://127.0.0.1:${port}/api/demo/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      await waitFor(() =>
        fetch(`http://127.0.0.1:${port}/_health`).then(
          (response) => response.ok,
          () => false,
        ),
      );
      await post("echo", { text: "hi" });
      await post("fail", {});
      // The dashboard has all that its pages show.
      await waitFor(async () => {
        const state = await (await fetch(`${dashboard}/api/state`)).json();
        return (
          state.failures.length > 0 &&
          state.api &&
          state.docs?.status === "ready"
        );
      });

      // The first page sets up the session that the events belong to.
      await browser.navigate("about:blank");
      browser.addEventListener<any>("Runtime.exceptionThrown", ({ data }) => {
        const { exception, text } = data.exceptionDetails;
        problems.push(`page error: ${exception?.description ?? text}`);
      });
      // What the browser itself reports, such as a file that did not load.
      browser.addEventListener<any>("Log.entryAdded", ({ data }) => {
        const { level, text, url } = data.entry;
        if (level === "error") problems.push(`browser: ${text} ${url ?? ""}`);
      });
      await browser.cdp("Runtime.enable");
      await browser.cdp("Log.enable");
      await browser.navigate(dashboard);

      // Requests is the first page. Its filters, search, order and time range:
      const rows = `document.querySelectorAll('main [role="listitem"]')`;
      await shows(`${rows}.length === 2`);
      await clickText("main label span", "Server error (5xx)");
      await shows(`${rows}.length === 1`);
      await clickText("main button", "Clear all");
      await shows(`${rows}.length === 2`);
      await browser.click('main input[aria-label="Search requests"]');
      await browser.type("echo");
      await shows(`${rows}.length === 1`);
      await clickText("main button", "Clear all");
      await shows(`${rows}.length === 2`);
      await clickText('main [role="radio"]', "Slowest");
      await shows(chosen("Slowest"));
      await clickText('main [role="radio"]', "1H");
      await shows(`${chosen("1H")} && ${rows}.length === 2`);
      await browser.click('[aria-label="Choose a time range"]');
      await clickText("form button", "Last 15 min");
      await clickText("form button", "Apply");
      await shows(
        `document.querySelector('[aria-label="Clear time range"]') && ${rows}.length === 2`,
      );
      await browser.click('[aria-label="Clear time range"]');
      await clickText('main [role="radio"]', "Live");
      await shows(`${chosen("Live")} && ${rows}.length === 2`);

      // The drawer of one request, with the line that its action logged.
      await clickText('main [role="listitem"] span', "/api/demo/echo");
      const drawer = `document.querySelector('[aria-label="Request details"]')`;
      await shows(`${drawer}?.innerText.includes("echo hi")`);
      await browser.click('[aria-label="Close details"]');
      await shows(`!${drawer}`);

      // Every page of the sidebar, and a text that only its data brings.
      const links = `[...document.querySelectorAll('nav[aria-label="Dashboard"] a')]`;
      expect(
        await browser.evaluate<string[]>(
          `${links}.map((link) => link.getAttribute("href").slice(2)).sort()`,
        ),
      ).toEqual(Object.keys(PAGES).sort());
      for (const [page, text] of Object.entries(PAGES)) {
        const link = `nav[aria-label="Dashboard"] a[href="#/${page}"]`;
        await browser.click(link);
        await shows(
          `document.querySelector('${link}[aria-current="page"]') && document.querySelector("main").innerText.includes(${JSON.stringify(text)})`,
        );
        if (page !== "workflows") continue;
        // A list of choices that opens over the page.
        await browser.click('button[aria-label="Workflow"]');
        await clickText('[role="option"]', "BrickListener/follow-up");
        await shows(
          `document.querySelector('button[aria-label="Workflow"]').innerText.includes("follow-up")`,
        );
      }
      expect(problems).toEqual([]);
    } catch (error) {
      console.error(output.read());
      throw error;
    } finally {
      child.kill();
      await child.exited;
      await output.finished;
    }
  },
  120_000,
);
