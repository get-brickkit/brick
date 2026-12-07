// Typechecks the ts and tsx code blocks of docs pages that opt in with
// `snippets: checked` in their frontmatter, against the built workspace
// packages (`bun run build` first). Each block is its own module, so a reader
// can copy any one of them.
//
// In a code block:
//   ```ts nocheck         skips the block
//   lines above `// ---cut---` are hidden setup: checked, not shown
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";
import { remark } from "remark";
import remarkMdx from "remark-mdx";
import { visit } from "unist-util-visit";
import { usersSource } from "../src/lib/hero-source";
import { tourStops } from "../src/lib/home-tour-source";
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
}

/** The blocks to check on one page, or none when the page has not opted in. */
export function extractSnippets(file: string, mdx: string): Snippet[] {
  const { data, content } = matter(mdx);
  if (data.snippets !== "checked" || data.draft === true) return [];
  const snippets: Snippet[] = [];
  visit(remark().use(remarkMdx).parse(content), "code", (node) => {
    if (node.lang !== "ts" && node.lang !== "tsx") return;
    if (node.meta?.split(/\s+/).includes("nocheck")) return;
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
    });
  });
  return snippets;
}

// The blocks are written as an app's code, so they are checked inside the
// example app: its node_modules link the workspace packages (built types) and
// hold the `effect`, `drizzle-orm` and `@effect/sql-sqlite-bun` versions the
// install instructions name. The folder is gitignored and removed after a run.
const scratchRoot = join(repoRoot, "examples/effect/.doc-snippets");

/** One message per type error, located in the Markdown file. */
export async function checkSnippets(snippets: Snippet[]): Promise<string[]> {
  if (snippets.length === 0) return [];
  mkdirSync(scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(scratchRoot, "run-"));
  try {
    const files = snippets.map((snippet, index) => {
      const source = `${snippet.setup}${snippet.setup ? "\n" : ""}${snippet.code}`;
      // Without an import or export a file is a script, and its names are global.
      const isModule = /^\s*(import|export)\b/m.test(source);
      const name = `${index}.${snippet.ext}`;
      writeFileSync(
        join(dir, name),
        isModule ? source : `${source}\nexport {};`,
      );
      return name;
    });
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
    for (const line of output.split("\n")) {
      const match = line.match(
        /^(?:.*[\\/])?(\d+)\.tsx?\((\d+),\d+\): error (TS\d+): (.*)$/,
      );
      if (!match) {
        // A continuation line belongs to the error before it.
        if (/^\s+\S/.test(line) && errors.length > 0)
          errors[errors.length - 1] += `\n    ${line.trim()}`;
        else if (line.trim()) errors.push(line.trim());
        continue;
      }
      const snippet = snippets[Number(match[1])]!;
      const setupLines = snippet.setup ? snippet.setup.split("\n").length : 0;
      const at = Number(match[2]) - setupLines;
      const where = at > 0 ? snippet.line + at : snippet.line;
      errors.push(
        `${relative(wwwRoot, snippet.file)}:${where} ${at > 0 ? "" : "(hidden setup) "}${match[3]}: ${match[4]}`,
      );
    }
    return errors;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const started = Date.now();
  const root = join(wwwRoot, "content/docs");
  const snippets: Snippet[] = [];
  let pages = 0;
  for await (const path of new Bun.Glob("**/*.mdx").scan(root)) {
    const file = join(root, path);
    const found = extractSnippets(file, readFileSync(file, "utf8"));
    if (found.length > 0) pages++;
    snippets.push(...found);
  }
  // The home page shows these without a docs page around them.
  const home = join(wwwRoot, "src/lib");
  const hero = {
    file: join(home, "hero-source.ts"),
    line: 1,
    setup: "",
    code: usersSource,
    ext: "ts",
  } as const;
  snippets.push(
    hero,
    ...tourStops.map((stop) => ({
      file: join(home, "home-tour-source.ts"),
      line: 1,
      setup: stop.setup,
      code: stop.code,
      ext: "ts" as const,
    })),
  );
  const errors = await checkSnippets(snippets);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    console.error(
      `\n${errors.length} snippet errors. Fix the block, or mark it \`ts nocheck\`. Run \`bun run build\` first if packages are missing.`,
    );
    process.exit(1);
  }
  console.log(
    `Checked ${snippets.length} snippets on ${pages} pages in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
  );
}
