import { Context, Effect, Layer, Option } from "effect";
import { CliError, CliOutput, type Command, type HelpDoc } from "effect/cli";

type Doc = HelpDoc.HelpDoc;
type FlagDoc = HelpDoc.FlagDoc;

/** What a command shows its parent's `Commands:` list, and after its own help. */
export interface CommandLayout {
  /** The positional arguments as usage prints them, such as `[entry]`. */
  readonly args: string;
  /** Whether the command has options of its own, apart from `--help`. */
  readonly options: boolean;
  /** Text printed after the command's help and after an error shows it. */
  readonly after?: string;
  /** Whether `help [command]` is listed among its subcommands. */
  readonly helpCommand?: boolean;
}

export const Layout = Context.Service<CommandLayout, CommandLayout>(
  "brickkit/cli/Layout",
);

const HELP_FLAG = "-h, --help";
const HELP_TEXT = "display help for command";
const VERSION_FLAG = "-V, --version";
const VERSION_TEXT = "output the version number";
const MIN_WIDTH_TO_WRAP = 40;
const DEFAULT_WIDTH = 80;
const ITEM_INDENT = "  ";
const SPACER = 2;

function boxWrap(text: string, width: number): string {
  if (width < MIN_WIDTH_TO_WRAP) return text;
  const wrapped: string[] = [];
  for (const line of text.split(/\r\n|\n/)) {
    const chunks = line.match(/[\s]*[^\s]+/g);
    if (chunks === null) {
      wrapped.push("");
      continue;
    }
    let current = [chunks.shift()!];
    let currentWidth = current[0]!.length;
    for (const chunk of chunks) {
      if (currentWidth + chunk.length <= width) {
        current.push(chunk);
        currentWidth += chunk.length;
        continue;
      }
      wrapped.push(current.join(""));
      const next = chunk.trimStart();
      current = [next];
      currentWidth = next.length;
    }
    wrapped.push(current.join(""));
  }
  return wrapped.join("\n");
}

function formatItem(
  term: string,
  termWidth: number,
  description: string,
  helpWidth: number,
): string {
  if (!description) return ITEM_INDENT + term;
  const remaining = helpWidth - termWidth - SPACER - ITEM_INDENT.length;
  const formatted =
    remaining < MIN_WIDTH_TO_WRAP || /\n[^\S\r\n]/.test(description)
      ? description
      : boxWrap(description, remaining).replace(
          /\n/g,
          `\n${" ".repeat(termWidth + SPACER)}`,
        );
  return (
    ITEM_INDENT +
    term.padEnd(termWidth) +
    " ".repeat(SPACER) +
    formatted.replace(/\n/g, `\n${ITEM_INDENT}`)
  );
}

type Item = readonly [term: string, description: string];

const layoutOf = (command: Command.Command.Any): CommandLayout =>
  Context.getOrUndefined(command.annotations, Layout) ?? {
    args: "",
    options: false,
  };

const nameOf = (command: Command.Command.Any) =>
  command.alias ? `${command.name}|${command.alias}` : command.name;

const visibleChildren = (command: Command.Command.Any) =>
  command.subcommands
    .flatMap((group) => group.commands)
    .filter((child) => !child.unlisted);

/** The commands from the root down to the one a help doc describes. */
function lineage(root: Command.Command.Any, path: ReadonlyArray<string>) {
  const commands = [root];
  for (const name of path.slice(1)) {
    const next = commands[commands.length - 1]!.subcommands.flatMap(
      (group) => group.commands,
    ).find((command) => command.name === name);
    if (!next) break;
    commands.push(next);
  }
  return commands;
}

const flagTerm = (flag: FlagDoc) =>
  `${[...flag.aliases, `--${flag.name}`].join(", ")}${flag.type === "boolean" ? "" : ` <${flag.type}>`}`;

const flagItem = (flag: FlagDoc): Item => [
  flagTerm(flag),
  Option.getOrElse(flag.description, () => ""),
];

/** The help `commander` printed, laid out from what `effect/cli` knows of a command. */
export function renderHelp(
  root: Command.Command.Any,
  doc: Doc,
  width: number,
): string {
  const commands = lineage(root, doc.commandPath ?? [root.name]);
  const command = commands[commands.length - 1]!;
  const layout = layoutOf(command);
  const children = visibleChildren(command);
  const args = (doc.args ?? []).map((arg) => `[${arg.name}]`).join(" ");

  const usage = [
    ...commands.slice(0, -1).map((ancestor) => ancestor.name),
    nameOf(command),
    "[options]",
    ...(children.length > 0 ? ["[command]"] : []),
    ...(args ? [args] : []),
  ].join(" ");

  const argumentItems: Item[] = (doc.args ?? []).map((arg) => [
    arg.name,
    Option.getOrElse(arg.description, () => ""),
  ]);
  const inherited: Item[] = (doc.inheritedFlags ?? []).map(flagItem);
  const isRoot = commands.length === 1;
  const optionItems: Item[] = [
    ...(isRoot ? [[VERSION_FLAG, VERSION_TEXT] as Item] : []),
    ...doc.flags.map(flagItem),
    [HELP_FLAG, HELP_TEXT],
  ];
  const globalItems: Item[] = isRoot
    ? []
    : [[VERSION_FLAG, VERSION_TEXT], ...inherited];
  const commandItems: Item[] = [
    ...children.map((child): Item => {
      const childLayout = layoutOf(child);
      const term = [
        nameOf(child),
        ...(childLayout.options ? ["[options]"] : []),
        ...(childLayout.args ? [childLayout.args] : []),
      ].join(" ");
      return [term, child.description ?? ""];
    }),
    ...(layout.helpCommand ? [["help [command]", HELP_TEXT] as Item] : []),
  ];

  const termWidth = Math.max(
    0,
    ...[argumentItems, optionItems, globalItems, commandItems].flatMap(
      (items) => items.map(([term]) => term.length),
    ),
  );
  const section = (heading: string, items: Item[]) =>
    items.length === 0
      ? []
      : [
          heading,
          ...items.map(([term, text]) =>
            formatItem(term, termWidth, text, width),
          ),
          "",
        ];

  const lines = [
    `Usage: ${usage}`,
    "",
    ...(doc.description ? [boxWrap(doc.description, width), ""] : []),
    ...section("Arguments:", argumentItems),
    ...section("Options:", optionItems),
    ...section("Global Options:", globalItems),
    ...section("Commands:", commandItems),
  ];
  return lines.join("\n") + (layout.after ? `${layout.after}\n` : "");
}

const plural = (count: number) => `${count} argument${count === 1 ? "" : "s"}`;

const MAX_DISTANCE = 3;

/** Optimal string alignment distance, as `commander` measured it. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > MAX_DISTANCE)
    return Math.max(a.length, b.length);
  const d: number[][] = [];
  for (let i = 0; i <= a.length; i++) d[i] = [i];
  for (let j = 0; j <= b.length; j++) d[0]![j] = j;
  for (let j = 1; j <= b.length; j++) {
    for (let i = 1; i <= a.length; i++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** The "Did you mean" line for the candidates closest to `word`. */
function suggestSimilar(word: string, names: ReadonlyArray<string>): string {
  const options = word.startsWith("--");
  const target = options ? word.slice(2) : word;
  const candidates = [...new Set(names)].map((name) =>
    options ? name.slice(2) : name,
  );
  let similar: string[] = [];
  let best = MAX_DISTANCE;
  for (const candidate of candidates) {
    if (candidate.length <= 1) continue;
    const distance = editDistance(target, candidate);
    const length = Math.max(target.length, candidate.length);
    if ((length - distance) / length <= 0.4) continue;
    if (distance < best) {
      best = distance;
      similar = [candidate];
    } else if (distance === best) similar.push(candidate);
  }
  similar.sort((a, b) => a.localeCompare(b));
  const shown = options ? similar.map((name) => `--${name}`) : similar;
  if (shown.length > 1) return `\n(Did you mean one of ${shown.join(", ")}?)`;
  return shown.length === 1 ? `\n(Did you mean ${shown[0]}?)` : "";
}

/** A parsing error in the words `commander` used. */
export function describeError(
  root: Command.Command.Any,
  error: CliError.NonShowHelpErrors,
  doc: Doc,
): string {
  switch (error._tag) {
    case "UnrecognizedOption": {
      const flags = [...doc.flags, ...(doc.inheritedFlags ?? [])].map(
        (flag) => `--${flag.name}`,
      );
      const suggestion = error.option.startsWith("--")
        ? suggestSimilar(error.option, [...flags, "--help", "--version"])
        : "";
      return `unknown option '${error.option}'${suggestion}`;
    }
    case "UnknownSubcommand": {
      const parent = lineage(root, doc.commandPath ?? [root.name]).at(-1)!;
      const names = visibleChildren(parent).flatMap((child) =>
        child.alias ? [child.name, child.alias] : [child.name],
      );
      if (layoutOf(parent).helpCommand) names.push("help");
      return `unknown command '${error.subcommand}'${suggestSimilar(error.subcommand, names)}`;
    }
    case "MissingArgument":
      return `missing required argument '${error.argument}'`;
    case "UnexpectedArgument": {
      const expected = doc.args?.length ?? 0;
      const name = doc.commandPath?.at(-1) ?? "";
      return `too many arguments for '${name}'. Expected ${plural(expected)} but got ${expected + error.arguments.length}: ${error.arguments.join(", ")}.`;
    }
    case "InvalidValue": {
      const flag = doc.flags
        .concat(doc.inheritedFlags ?? [])
        .find((candidate) => candidate.name === error.option);
      const term = flag ? flagTerm(flag) : `--${error.option}`;
      return error.value === "" && error.expected === flag?.type
        ? `option '${term}' argument missing`
        : `option '${term}' argument '${error.value}' is invalid. ${error.expected}`;
    }
    default:
      return error.message;
  }
}

const widthOf = (stream: NodeJS.WriteStream) =>
  (stream.isTTY ? stream.columns : undefined) ?? DEFAULT_WIDTH;

/** Prints help, errors and the version the way `commander` did. */
export const commanderOutput = (
  root: Command.Command.Any,
  version: string,
): Layer.Layer<never> =>
  CliOutput.layerPresenter({
    present: (event) =>
      Effect.sync(() => {
        switch (event._tag) {
          case "Version":
            process.stdout.write(`${version}\n`);
            return;
          case "Help": {
            const requested = event.reason === "Requested";
            const stream = requested ? process.stdout : process.stderr;
            stream.write(renderHelp(root, event.helpDoc, widthOf(stream)));
            return;
          }
          case "InvalidInvocation": {
            const [error] = event.errors;
            if (error)
              process.stderr.write(
                `error: ${describeError(root, error, event.helpDoc)}\n\n`,
              );
            process.stderr.write(
              renderHelp(root, event.helpDoc, widthOf(process.stderr)),
            );
          }
        }
      }),
  });
