// Builds the CLI reference from the `brick` command's own help.
//
// It runs `brick -h`, then `-h` on every command and subcommand it lists, and
// writes content/docs/reference/cli.mdx: one section per command with its
// usage, arguments, and options. Like the API reference, the page is generated
// at build time and not committed (see .gitignore).
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wwwRoot = resolve(here, "..");
const repoRoot = resolve(wwwRoot, "..");
const bin = join(repoRoot, "packages/cli/src/bin.ts");
const outFile = join(wwwRoot, "content/docs/reference/cli.mdx");

/** A term and its description, from a section such as `Options:`. */
export interface Item {
  term: string;
  description: string;
}

/** What one `-h` prints. */
export interface Help {
  usage: string;
  description: string;
  /** `Arguments`, `Options`, `Global Options`, `Commands`, and free-text sections. */
  sections: { title: string; items: Item[]; text: string[] }[];
}

/** Parses commander-style help: `Usage:`, a description, then titled sections. */
export function parseHelp(output: string): Help {
  const lines = output.replace(/\r/g, "").split("\n");
  const usage = (lines.shift() ?? "").replace(/^Usage:\s*/, "").trim();
  const description: string[] = [];
  const sections: Help["sections"] = [];
  for (const line of lines) {
    const title = /^(\S.*):\s*$/.exec(line);
    if (title) {
      sections.push({ title: title[1]!, items: [], text: [] });
      continue;
    }
    const section = sections.at(-1);
    if (!section) {
      if (line.trim()) description.push(line.trim());
      continue;
    }
    if (!line.trim()) continue;
    section.text.push(line.trimEnd());
    // An item starts two spaces in; its description sits after two or more spaces.
    const item = /^ {2}(\S.*?)(?: {2,}(\S.*))?$/.exec(line);
    if (item)
      section.items.push({ term: item[1]!, description: item[2] ?? "" });
    else if (/^ {3,}\S/.test(line) && section.items.length > 0) {
      const last = section.items.at(-1)!;
      last.description = `${last.description} ${line.trim()}`.trim();
    }
  }
  return { usage, description: description.join(" "), sections };
}

function help(path: string[]): Help {
  const run = Bun.spawnSync(["bun", bin, ...path, "-h"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
  });
  const output = run.stdout.toString() || run.stderr.toString();
  const parsed = parseHelp(output);
  const expected = ["brick", ...path].join(" ");
  // A path the CLI does not recognise prints the root help instead of failing.
  if (path.length > 0 && !parsed.usage.startsWith(expected))
    throw new Error(
      `[cli-reference] \`brick ${path.join(" ")} -h\` printed the help of \`${parsed.usage}\``,
    );
  return parsed;
}

/** The section titled `title`, or an empty one. */
const section = (h: Help, title: string) =>
  h.sections.find((s) => s.title === title) ?? { title, items: [], text: [] };

/** Command names a `Commands:` section lists, without `help`. */
const subcommands = (h: Help) =>
  section(h, "Commands")
    .items.map((item) => item.term.split(/\s/)[0]!.split("|")[0]!)
    .filter((name) => name !== "help");

const ITEM_SECTIONS = new Set([
  "Arguments",
  "Options",
  "Global Options",
  "Commands",
]);

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/</g, "&lt;");
const code = (text: string) => `\`${text.replace(/\|/g, "\\|")}\``;

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

interface Command {
  path: string[];
  help: Help;
}

function collect(path: string[] = []): Command[] {
  const h = help(path);
  return [
    { path, help: h },
    ...subcommands(h).flatMap((name) => collect([...path, name])),
  ];
}

const anchor = (path: string[]) => ["brick", ...path].join("-");

function renderCommand(command: Command, rootText: Set<string>): string {
  const { help: h, path } = command;
  const out = [
    `## ${["brick", ...path].join(" ")}`,
    "",
    cell(h.description),
    "",
    "```sh",
    h.usage,
    "```",
    "",
  ];
  const args = section(h, "Arguments").items;
  if (args.length > 0)
    out.push(
      table(
        ["Argument", "Description"],
        args.map((a) => [code(a.term), cell(a.description)]),
      ),
      "",
    );
  const options = section(h, "Options").items.filter(
    (o) => !o.term.startsWith("-h,"),
  );
  if (options.length > 0)
    out.push(
      table(
        ["Option", "Description"],
        options.map((o) => [code(o.term), cell(o.description)]),
      ),
      "",
    );
  const children = section(h, "Commands").items.filter(
    (c) => !c.term.startsWith("help"),
  );
  if (children.length > 0)
    out.push(
      table(
        ["Subcommand", "Description"],
        children.map((c) => {
          const name = c.term.split(/\s/)[0]!;
          return [
            `[${code(name)}](#${anchor([...path, name])})`,
            cell(c.description),
          ];
        }),
      ),
      "",
    );
  for (const extra of h.sections) {
    if (ITEM_SECTIONS.has(extra.title)) continue;
    const body = extra.text.join("\n");
    if (rootText.has(`${extra.title}\n${body}`)) continue;
    out.push(`**${extra.title}**`, "", "```text", body, "```", "");
  }
  return out.join("\n");
}

export function renderCliReference(commands: Command[]): string {
  const [root, ...rest] = commands;
  const rootText = new Set(
    root!.help.sections
      .filter((s) => !ITEM_SECTIONS.has(s.title))
      .map((s) => `${s.title}\n${s.text.join("\n")}`),
  );
  const global = section(root!.help, "Options").items.filter(
    (o) => !o.term.startsWith("-h,"),
  );
  const notes = root!.help.sections
    .filter((s) => !ITEM_SECTIONS.has(s.title))
    .flatMap((s) => [
      `**${s.title}**`,
      "",
      "```text",
      s.text.join("\n"),
      "```",
      "",
    ]);
  return `---
# Generated by scripts/generate-cli-reference.ts from \`brick -h\`. Edit the CLI's help text, not this.
title: CLI commands
description: Every brick command, argument, and option, generated from the CLI's help.
---

Every command of the \`brick\` binary from \`@brickkit/cli\`, with the arguments and options its \`-h\` prints. \`bun run --cwd www api:generate\` builds this page from that help. \`brick\` with no command runs \`brick dev\`.

${table(
  ["Command", "Description"],
  rest.map((c) => [
    `[${code(["brick", ...c.path].join(" "))}](#${anchor(c.path)})`,
    cell(c.help.description),
  ]),
)}

## Options for every command

${table(
  ["Option", "Description"],
  [
    ...global.map((o) => [code(o.term), cell(o.description)]),
    [code("-h, --help"), "Print the help of the command."],
  ],
)}

${notes.join("\n")}
${rest.map((c) => renderCommand(c, rootText)).join("\n")}
## Next

- [Configuration](/docs/reference/configuration) lists the \`brick.config.ts\` keys that set these options' defaults.
- [CLI](/docs/cli) explains what each command does.
`;
}

export async function generateCliReference(): Promise<void> {
  const started = Date.now();
  const commands = collect();
  await writeFile(outFile, renderCliReference(commands));
  console.log(
    `[cli-reference] ${commands.length - 1} commands in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
}

if (import.meta.main) await generateCliReference();
