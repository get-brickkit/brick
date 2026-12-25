// The written tutorial, done as its reader does it: its files as they stand at the end, and the tests that step 7 runs.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { extractSnippets } from "../scripts/check-doc-snippets";

const root = join(import.meta.dir, "..");
const page = join(root, "content/docs/(docs)/tutorial.mdx");

/** Makes one edit that the page describes. It throws when the file no longer has the text, so the page and this test stay together. */
function edit(source: string, find: string | RegExp, replacement: string) {
  const edited = source.replace(find, () => replacement);
  if (edited === source) throw new Error(`tutorial.mdx: no ${find} to edit`);
  return edited;
}

/** The files of the page, each in its last version. */
function projectOf(mdx: string): Map<string, string> {
  const files = new Map<string, string>();
  let database = "";
  for (const { title, code, nocheck } of extractSnippets(page, mdx)) {
    if (!title) continue;
    if (nocheck === undefined) files.set(title, code);
    else if (code.startsWith("export const database")) database = code;
  }
  // Steps 6 and 7 show only the lines of src/notes.ts that change.
  let notes = files.get("src/notes.ts") ?? "";
  notes = edit(notes, /export const database = [\s\S]*?\n\}\);/, database);
  notes = edit(notes, "{ Effect, Layer,", "{ Config, Effect, Layer,");
  notes = edit(
    notes,
    "{ notes, outbox } from",
    "{ notes, outbox, schedules } from",
  );
  return files.set("src/notes.ts", notes);
}

test("the tests of the written tutorial pass", async () => {
  // Inside www, so that the files find the workspace packages. The folder is gitignored.
  const scratch = join(root, ".doc-snippets");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "tutorial-"));
  try {
    for (const [path, source] of projectOf(readFileSync(page, "utf8")))
      await Bun.write(join(dir, path), source);
    const run = Bun.spawn([process.execPath, "test", "./src/notes.test.ts"], {
      cwd: dir,
      env: { ...process.env, DATABASE_PATH: ":memory:" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, errors] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ]);
    if ((await run.exited) !== 0) throw new Error(`${output}${errors}`);
    expect(errors).toContain(" 0 fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
