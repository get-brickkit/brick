// Typechecks the ts and tsx code blocks of docs pages that opt in with
// `snippets: checked` in their frontmatter, and those of every file of the agent
// skill (`skills/brick`), against the built workspace packages (`bun run build`
// first).
//
// A block without a `title` is its own module, so a reader can copy it.
// Blocks with a `title` are the files of one project: the title is the file's
// path, and a later block with the same title is the next version of that
// file. Each block is checked with the other files of its page as they stand
// at that block, so `import { notes } from "./notes"` resolves.
//
// In a code block:
//   ```ts nocheck="why"   skips the block, and says why. It is not a file of the
//                         page, so a fragment replaces nothing. A reason is
//                         required.
//   lines above `// ---cut---` are hidden setup: checked, not shown
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";
import { remark } from "remark";
import remarkMdx from "remark-mdx";
import { visit } from "unist-util-visit";
import { snippets as landingSnippets } from "../src/lib/landing-source";
import { splitSetup } from "../src/lib/snippets";

const wwwRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = join(wwwRoot, "..");

export interface Snippet {
  /** The page that holds the block. */
  file: string;
  /** The line of the opening fence. */
  line: number;
  setup: string;
  code: string;
  ext: "ts" | "tsx";
  /** The block's `title`: the path of its file in the page's project. */
  title?: string;
  /** The reason the block is marked `nocheck`, or undefined when it is checked. */
  nocheck?: string;
}

/** The `nocheck="reason"` of a fence's meta string. A bare `nocheck` has no reason. */
function nocheckOf(meta: string | null | undefined): string | undefined {
  const found = meta?.match(
    /(?:^|\s)nocheck(?:=(?:"([^"]*)"|'([^']*)'|(\S+)))?(?=\s|$)/,
  );
  if (!found) return undefined;
  return found[1] ?? found[2] ?? found[3] ?? "";
}

/** The `title` of a fence's meta string, such as `title="src/app.ts"`. */
function titleOf(meta: string | null | undefined): string | undefined {
  const title = meta?.match(/\btitle=(?:"([^"]*)"|'([^']*)'|(\S+))/);
  return title?.[1] ?? title?.[2] ?? title?.[3];
}

/** The ts and tsx blocks of one page, or none when the page has not opted in. A plain Markdown file (the agent skill) is always in. */
export function extractSnippets(file: string, mdx: string): Snippet[] {
  const { data, content } = matter(mdx);
  const isMdx = !file.endsWith(".md");
  if (isMdx && (data.snippets !== "checked" || data.draft === true)) return [];
  const snippets: Snippet[] = [];
  const markdown = isMdx ? remark().use(remarkMdx) : remark();
  visit(markdown.parse(content), "code", (node) => {
    if (node.lang !== "ts" && node.lang !== "tsx") return;
    const { setup, shown } = splitSetup(node.value);
    snippets.push({
      file,
      // `content` follows the frontmatter, which gray-matter strips.
      line:
        (node.position?.start.line ?? 1) +
        mdx.slice(0, mdx.length - content.length).split("\n").length -
        1,
      setup,
      code: shown,
      ext: node.lang,
      title: titleOf(node.meta),
      nocheck: nocheckOf(node.meta),
    });
  });
  return snippets;
}

// The blocks are written as an app's code, so they are checked inside the docs
// site: its node_modules link the workspace packages (built types) and hold the
// `effect`, `drizzle-orm` and `@effect/sql-sqlite-bun` versions the install
// instructions name. The folder is gitignored and removed after a run.
const scratchRoot = join(wwwRoot, ".doc-snippets");

/** The file a block is written to: its title, or a name of its own. */
function pathOf(snippet: Snippet): string {
  const title = snippet.title?.replace(/^\.?\//, "");
  if (!title || title.split("/").includes(".."))
    return `snippet.${snippet.ext}`;
  return /\.[cm]?tsx?$/.test(title) ? title : `${title}.${snippet.ext}`;
}

/** What a block holds as a file: hidden setup, then the shown code. */
function sourceOf(snippet: Snippet): string {
  const source = `${snippet.setup}${snippet.setup ? "\n" : ""}${snippet.code}`;
  // Without an import or export a file is a script, and its names are global.
  return /^\s*(import|export)\b/m.test(source)
    ? source
    : `${source}\nexport {};`;
}

function write(path: string, source: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

/**
 * One message per type error, located in the Markdown file. A block is checked
 * in a folder of its own, next to the titled blocks of its page that come
 * before it, so the files of a page can import each other. A type error in
 * another file than the block's own is not reported: that file was checked at
 * its own block.
 */
export async function checkSnippets(snippets: Snippet[]): Promise<string[]> {
  if (snippets.length === 0) return [];
  mkdirSync(scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(scratchRoot, "run-"));
  try {
    const files: string[] = [];
    // Folder of each checked block, and the path of its own file in it.
    const owners = new Map<string, { snippet: Snippet; path: string }>();
    // The titled files of each page, as they stand at the current block.
    const projects = new Map<string, Map<string, string>>();
    snippets.forEach((snippet, index) => {
      const path = pathOf(snippet);
      const source = sourceOf(snippet);
      const project = projects.get(snippet.file) ?? new Map<string, string>();
      projects.set(snippet.file, project);
      if (snippet.nocheck !== undefined) return;
      if (snippet.title) project.set(path, source);
      const folder = `s${index}`;
      for (const [other, text] of project)
        write(join(dir, folder, other), text);
      write(join(dir, folder, path), source);
      files.push(`${folder}/${path}`);
      owners.set(folder, { snippet, path });
    });
    if (files.length === 0) return [];
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          esModuleInterop: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2023", "DOM"],
          jsx: "react-jsx",
          types: ["bun"],
          typeRoots: [join(repoRoot, "node_modules/@types")],
        },
        files,
      }),
    );
    const tsc = Bun.spawn(
      [
        join(wwwRoot, "node_modules/.bin/tsc"),
        "-p",
        join(dir, "tsconfig.json"),
        "--pretty",
        "false",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const output = await new Response(tsc.stdout).text();
    await tsc.exited;
    const errors: string[] = [];
    // Whether the error being read is one to report.
    let reporting = false;
    for (const line of output.split("\n")) {
      const match = line.match(
        /^(?:.*[\\/])?(s\d+)\/(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/,
      );
      if (!match) {
        // A continuation line belongs to the error before it.
        if (/^\s+\S/.test(line)) {
          if (reporting) errors[errors.length - 1] += `\n    ${line.trim()}`;
        } else if (line.trim()) {
          reporting = true;
          errors.push(line.trim());
        }
        continue;
      }
      const owner = owners.get(match[1]!)!;
      reporting = owner.path === match[2];
      if (!reporting) continue;
      const { snippet } = owner;
      const setupLines = snippet.setup ? snippet.setup.split("\n").length : 0;
      const at = Number(match[3]) - setupLines;
      const where = at > 0 ? snippet.line + at : snippet.line;
      errors.push(
        `${relative(wwwRoot, snippet.file)}:${where} ${at > 0 ? "" : "(hidden setup) "}${match[4]}: ${match[5]}`,
      );
    }
    return errors;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const started = Date.now();
  const snippets: Snippet[] = [];
  let pages = 0;
  for (const [dir, pattern] of [
    ["content/docs", "**/*.mdx"],
    ["content/blog", "**/*.mdx"],
    ["../skills/brick", "**/*.md"],
  ] as const) {
    const root = join(wwwRoot, dir);
    for await (const path of new Bun.Glob(pattern).scan(root)) {
      const file = join(root, path);
      const found = extractSnippets(file, readFileSync(file, "utf8"));
      if (found.length > 0) pages++;
      snippets.push(...found);
    }
  }
  // The home page shows these without a docs page around them.
  const home = join(wwwRoot, "src/lib");
  snippets.push(
    ...landingSnippets.map((snippet) => ({
      file: join(home, "landing-source.ts"),
      line: 1,
      setup: snippet.setup ?? "",
      code: snippet.code,
      ext: "ts" as const,
    })),
  );
  const errors = await checkSnippets(snippets);
  for (const snippet of snippets)
    if (snippet.nocheck === "")
      errors.push(
        `${relative(wwwRoot, snippet.file)}:${snippet.line} nocheck needs a reason: nocheck="why".`,
      );
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    console.error(
      `\n${errors.length} snippet errors. Fix the block, or mark it \`ts nocheck\`. Run \`bun run build\` first if packages are missing.`,
    );
    process.exit(1);
  }
  const skipped = snippets.filter(
    (snippet) => snippet.nocheck !== undefined,
  ).length;
  console.log(
    `Checked ${snippets.length - skipped} snippets on ${pages} pages (${skipped} marked nocheck) in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
  );
}
