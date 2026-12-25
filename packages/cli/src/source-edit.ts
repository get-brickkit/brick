// Small, conservative edits to a user's TypeScript source: add an import, or an
// item to an array or object literal inside a call. Each returns `undefined`
// when the code is not shaped as expected, so the caller prints the line to add
// and leaves the file alone.

const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The index after a string or comment that starts at `i`, or `i` when none does. */
function skip(source: string, i: number): number {
  const char = source[i];
  if (char === "/" && source[i + 1] === "/") {
    const end = source.indexOf("\n", i);
    return end === -1 ? source.length : end;
  }
  if (char === "/" && source[i + 1] === "*") {
    const end = source.indexOf("*/", i + 2);
    return end === -1 ? source.length : end + 1;
  }
  if (char === '"' || char === "'" || char === "`") {
    // A `${ }` inside a template is read as text; the parse check afterwards rejects an edit that this misjudged.
    let j = i + 1;
    while (j < source.length && source[j] !== char)
      j += source[j] === "\\" ? 2 : 1;
    return j;
  }
  return i;
}

const isQuote = (char: string | undefined) =>
  char === '"' || char === "'" || char === "`";
const eolOf = (source: string) => (source.includes("\r\n") ? "\r\n" : "\n");

/**
 * `source` with the text of every string and comment blanked, and its length
 * and line breaks kept, so a pattern sees code only and an index in the result
 * is an index in `source`. A string keeps its quotes.
 * shortcut: regex literals and `${}` code inside a template are not read; upgrade if an edit or a lint rule needs one.
 */
export function code(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  let out = "";
  let at = 0;
  for (let i = 0; i < source.length; i++) {
    const next = skip(source, i);
    if (next === i) continue;
    out += source.slice(at, i);
    if (isQuote(source[i]))
      out +=
        source[i] + blank(source.slice(i + 1, next)) + (source[next] ?? "");
    else out += blank(source.slice(i, next + 1));
    i = next;
    at = next + 1;
  }
  return out + source.slice(at);
}

/** Index of the bracket that closes the one at `open` in `masked` code. */
export function closing(masked: string, open: number): number | undefined {
  const stack: string[] = [];
  for (let i = open; i < masked.length; i++) {
    const char = masked[i]!;
    if (PAIRS[char]) stack.push(PAIRS[char]!);
    else if (char === ")" || char === "]" || char === "}") {
      if (stack.pop() !== char) return undefined;
      if (stack.length === 0) return i;
    }
  }
  return undefined;
}

/**
 * Property `key` of the object literal between `open` and `close`: where its
 * value starts, or `"other"` when the key is there in a form this does not edit
 * (shorthand, a method). A word counts as a key only straight after the
 * opening brace or a comma, so `a ? services : b` has no `services` key.
 */
function property(
  source: string,
  masked: string,
  open: number,
  close: number,
  key: string,
): number | "other" | undefined {
  let depth = 0;
  let previous = "";
  for (let i = open; i < close; i++) {
    const char = masked[i]!;
    if (isQuote(char)) {
      const end = masked.indexOf(char, i + 1);
      if (end === -1) return "other";
      // `"services": [...]` is the key in a spelling this does not edit.
      if (
        depth === 1 &&
        (previous === "{" || previous === ",") &&
        source.slice(i + 1, end) === key &&
        /^\s*:/.test(masked.slice(end + 1))
      )
        return "other";
      previous = '"';
      i = end;
      continue;
    }
    if (/\s/.test(char)) continue;
    // A computed key may be any name.
    if (depth === 1 && char === "[" && (previous === "{" || previous === ","))
      return "other";
    if (depth === 1 && /[\w$]/.test(char) && !/[\w$.]/.test(masked[i - 1]!)) {
      const word = /^[\w$]+/.exec(masked.slice(i))![0];
      const after = /^\s*:\s*/.exec(masked.slice(i + word.length));
      if (word === key && (previous === "{" || previous === ","))
        return after ? i + word.length + after[0].length : "other";
      // `get services() {}`, `async services() {}`: a method of the name.
      if (word === key && previous === "w") return "other";
      i += word.length - 1;
      previous = "w";
      continue;
    }
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    previous = char;
  }
  return undefined;
}

/** Whether the array between `open` and `close` has `word` as one of its items (`word as never` too). */
function hasItem(masked: string, open: number, close: number, word: string) {
  let depth = 0;
  let previous = "";
  for (let i = open; i < close; i++) {
    const char = masked[i]!;
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    else if (
      depth === 1 &&
      /[\w$]/.test(char) &&
      !/[\w$.]/.test(masked[i - 1]!)
    ) {
      const found = /^[\w$]+/.exec(masked.slice(i))![0];
      // After `as`, a name is a type, not an item.
      if (
        found === word &&
        previous !== "as" &&
        previous !== "satisfies" &&
        /^\s*(?:,|$|(?:as|satisfies)\s)/.test(
          masked.slice(i + found.length, close),
        )
      )
        return true;
      i += found.length - 1;
      previous = found;
      continue;
    }
    if (!/\s/.test(char)) previous = char;
  }
  return false;
}

/** Insert `item` as the last element of the array or last property of the object between `open` and `close`. */
function insertItem(
  source: string,
  masked: string,
  open: number,
  close: number,
  item: string,
) {
  const eol = eolOf(source);
  const inner = source.slice(open + 1, close);
  if (inner.trim() === "") {
    const pad = source[open] === "{" ? " " : "";
    return `${source.slice(0, open + 1)}${pad}${item}${pad}${source.slice(close)}`;
  }
  const end = masked.slice(0, close).trimEnd().length;
  // Only comments inside: the item goes first, before them.
  if (end === open + 1)
    return `${source.slice(0, open + 1)}${item}${source.slice(open + 1)}`;
  const comma = source[end - 1] === ",";
  if (!inner.includes("\n"))
    return `${source.slice(0, end)}${comma ? " " : ", "}${item}${source.slice(end)}`;
  const lineStart = source.lastIndexOf("\n", end - 1) + 1;
  const indent = /^[ \t]*/.exec(source.slice(lineStart))![0];
  // The new item goes on its own line after the last one, and after a comment that ends that line.
  const ownLine = source.slice(end, close).includes("\n");
  let at = ownLine ? source.indexOf("\n", end) : close;
  if (ownLine && source[at - 1] === "\r") at--;
  return (
    source.slice(0, end) +
    (comma ? "" : ",") +
    source.slice(end, at) +
    `${eol}${indent}${item}${ownLine ? "," : ""}` +
    source.slice(at)
  );
}

/** Whether the TypeScript in `source` parses. */
export function parses(source: string): boolean {
  try {
    new Bun.Transpiler({ loader: "ts" }).transformSync(source);
    return true;
  } catch {
    return false;
  }
}

/** `key: { next: [item] }` for a path that does not exist yet. */
function created(
  path: string[],
  item: string,
  shape: "array" | "object",
): string {
  const [key, ...rest] = path;
  if (rest.length === 0)
    return `${key}: ${shape === "array" ? `[${item}]` : `{ ${item} }`}`;
  return `${key}: { ${created(rest, item, shape)} }`;
}

/** The index after each `call` that a `(` follows, in `masked` code. */
const callsTo = (masked: string, call: string) =>
  [
    ...masked.matchAll(
      new RegExp(
        `(?<![\\w$.])${call.replace(/[\\.$]/g, "\\$&")}(?=\\s*\\()`,
        "g",
      ),
    ),
  ].map((match) => match.index + call.length);

/**
 * The index of the `{` of the object literal that the one call to `call` takes:
 * `call({ ... })`, or `call(options)` where the file declares `const options = { ... }`.
 * `undefined` when the call is absent or not alone, or the argument is another shape.
 */
function optionsOf(masked: string, call: string): number | undefined {
  const calls = callsTo(masked, call);
  if (calls.length !== 1) return undefined;
  const rest = masked.slice(calls[0]!);
  // `Brick.Database(name, { ... })` takes its options second.
  const lead = String.raw`^\s*\(\s*(?:(?:["'\x60][^"'\x60]*["'\x60]|[\w$.]+)\s*,\s*)?`;
  const literal = new RegExp(`${lead}\\{`).exec(rest);
  if (literal) return calls[0]! + literal[0].length - 1;
  const name = new RegExp(`${lead}([A-Za-z_$][\\w$]*)\\s*\\)`).exec(rest)?.[1];
  if (!name) return undefined;
  const declaration = new RegExp(
    `\\b(?:const|let|var)\\s+${name.replace(/[\\$]/g, "\\$&")}\\s*(?::[^=;]+?)?=\\s*\\{`,
    "g",
  );
  const found = [...masked.matchAll(declaration)];
  return found.length === 1
    ? found[0]!.index + found[0]![0].length - 1
    : undefined;
}

/**
 * Add `item` to the array (`shape` `"array"`) or object (`"object"`, `item` is
 * `key: value`) found by following `path` through the object literal that
 * `call(` takes, creating what is missing. Returns the new source (the source
 * itself when `item` is already there), or `undefined` when `call` is absent
 * or not alone, a property on the path is not a plain literal, or the result
 * does not parse.
 */
export function addToCall(
  source: string,
  call: string,
  path: string[],
  item: string,
  shape: "array" | "object",
): string | undefined {
  const masked = code(source);
  let open = optionsOf(masked, call);
  if (open === undefined) return undefined;
  for (let step = 0; step < path.length; step++) {
    const close = closing(masked, open);
    if (close === undefined) return undefined;
    const key = path[step]!;
    const at = property(source, masked, open, close, key);
    if (at === "other") return undefined;
    if (at === undefined) {
      // A spread may already hold the key; adding it after would override it.
      if (masked.slice(open, close).includes("...")) return undefined;
      const next = insertItem(
        source,
        masked,
        open,
        close,
        created(path.slice(step), item, shape),
      );
      return parses(next) ? next : undefined;
    }
    const last = step === path.length - 1;
    if (source[at] !== (last ? (shape === "array" ? "[" : "{") : "{"))
      return undefined;
    const end = closing(masked, at);
    // Only a plain literal: `[a].concat(b)` or `[a] as const` is not edited.
    if (end === undefined) return undefined;
    const after = masked.slice(end + 1, close).trimStart()[0];
    if (after !== undefined && after !== ",") return undefined;
    if (last) {
      if (shape === "array") {
        if (hasItem(masked, at, end, item)) return source;
      } else {
        const [name, value] = item.split(/:\s*/) as [string, string];
        const present = property(source, masked, at, end, name);
        if (present === "other") return undefined;
        if (present !== undefined)
          return source.slice(present).startsWith(value) &&
            !/[\w$]/.test(source[present + value.length] ?? "")
            ? source
            : undefined;
      }
      const next = insertItem(source, masked, at, end, item);
      return parses(next) ? next : undefined;
    }
    open = at;
  }
  return undefined;
}

/** An `import` statement at the start of a line, in code: matched in the masked text, so a comment holds none. */
const IMPORT = /^import\s(?:[^;]*?\sfrom\s)?["'][^"']*["'];?[ \t]*$/gm;

/** The import statements of `source`, as written, with where each starts. */
function importsOf(source: string): { text: string; index: number }[] {
  return [...code(source).matchAll(IMPORT)].map((match) => ({
    text: source.slice(match.index, match.index + match[0].length),
    index: match.index,
  }));
}

/** What an `import` statement binds, and where from. */
function parseImport(statement: string) {
  const masked = code(statement);
  const match =
    /^import\s+(?:type\s+)?([\s\S]*?)\s*from\s*["']([^"']*)["']/d.exec(masked);
  if (!match) return undefined;
  const clause = match[1]!;
  /** `imported` is what the module exports, `local` what the file calls it. */
  const bindings: { imported: string; local: string }[] = [];
  const braces = /\{([\s\S]*?)\}/.exec(clause);
  for (const part of braces?.[1]!.split(",") ?? []) {
    const [imported, local] = part
      .trim()
      .replace(/^type\s+/, "")
      .split(/\s+as\s+/);
    if (imported) bindings.push({ imported, local: local ?? imported });
  }
  const rest = clause.replace(/\{[\s\S]*?\}/, "");
  const star = /\*\s*as\s+([\w$]+)/.exec(rest);
  if (star) bindings.push({ imported: "*", local: star[1]! });
  const first = /^\s*([\w$]+)\s*,?\s*$/.exec(
    rest.replace(/\*\s*as\s+[\w$]+/, ""),
  );
  if (first) bindings.push({ imported: "default", local: first[1]! });
  const [from, to] = match.indices![2]!;
  return {
    names: bindings.map((binding) => binding.local),
    bindings,
    from: statement.slice(from, to),
  };
}

/** Where the file's own name `local` is imported from, and what the module calls it. */
export function importOf(
  source: string,
  local: string,
): { name: string; from: string } | undefined {
  for (const { text } of importsOf(source)) {
    const entry = parseImport(text);
    const binding = entry?.bindings.find((found) => found.local === local);
    if (entry && binding) return { name: binding.imported, from: entry.from };
  }
  return undefined;
}

/** What `source` calls `name` of `@brickkit/core`: `Brick.Service`, `Service`, or the names it gives them. */
export function coreNames(source: string, name: string): string[] {
  return importsOf(source).flatMap(({ text }) => {
    const entry = parseImport(text);
    if (entry?.from !== "@brickkit/core") return [];
    return entry.bindings.flatMap(({ imported, local }) =>
      imported === "*"
        ? [`${local}.${name}`]
        : imported === name
          ? [local]
          : [],
    );
  });
}

/** The source of a pattern that matches each of `coreNames`, or nothing when there is none. */
export function coreCall(source: string, name: string): string {
  const names = coreNames(source, name);
  return names.length
    ? `(?<![\\w$.])(?:${names.map((found) => found.replace(/[\\.$]/g, "\\$&")).join("|")})`
    : "(?!)";
}

/** The names given as a plain string to the calls of `name` of `@brickkit/core`: `orders` in `Brick.Service("orders")`. */
export function callNames(source: string, name: string): string[] {
  const calls = new RegExp(
    `${coreCall(source, name)}\\s*\\(\\s*(["'\`])([^"'\`]*)\\1`,
    "dg",
  );
  return [...code(source).matchAll(calls)].map((match) =>
    source.slice(...match.indices![2]!),
  );
}

/** The code between the parentheses of each call to `call` in `source`. */
export function callArguments(source: string, call: string): string[] {
  const masked = code(source);
  return callsTo(masked, call).flatMap((after) => {
    const open = masked.indexOf("(", after);
    const end = closing(masked, open);
    return end === undefined ? [] : [masked.slice(open + 1, end)];
  });
}

/** Every name the file's imports and top-level declarations bind. */
function bound(source: string): {
  imports: ReturnType<typeof parseImport>[];
  names: Set<string>;
} {
  const imports = importsOf(source).map((entry) => parseImport(entry.text));
  const names = new Set(imports.flatMap((entry) => entry?.names ?? []));
  for (const match of code(source).matchAll(
    /\b(?:const|let|var|function\*?|class|enum|type|interface|namespace)\s+([\w$]+)/g,
  ))
    names.add(match[1]!);
  return { imports, names };
}

/**
 * Add an `import` line after the file's last import, or at its top. The file
 * is returned as it is when it has the import already, and `undefined` when
 * the file binds one of its names to something else.
 */
export function addImport(source: string, line: string): string | undefined {
  const wanted = parseImport(line)!;
  const { imports, names } = bound(source);
  if (
    imports.some(
      (entry) =>
        entry?.from === wanted.from &&
        wanted.names.every((name) => entry.names.includes(name)),
    )
  )
    return source;
  if (wanted.names.some((name) => names.has(name))) return undefined;
  const eol = eolOf(source);
  let end = 0;
  for (const entry of importsOf(source)) end = entry.index + entry.text.length;
  return end === 0
    ? `${line}${eol}${source}`
    : `${source.slice(0, end)}${eol}${line}${source.slice(end)}`;
}
