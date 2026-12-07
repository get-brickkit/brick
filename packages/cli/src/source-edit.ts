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

/** Index of the bracket that closes the one at `open`. */
function closing(source: string, open: number): number | undefined {
  const stack: string[] = [];
  for (let i = open; i < source.length; i++) {
    i = skip(source, i);
    const char = source[i]!;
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
 * (shorthand, a string key).
 */
function property(
  source: string,
  open: number,
  close: number,
  key: string,
): number | "other" | undefined {
  let depth = 0;
  for (let i = open; i < close; i++) {
    i = skip(source, i);
    const char = source[i]!;
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    else if (
      depth === 1 &&
      /[\w$]/.test(char) &&
      !/[\w$.]/.test(source[i - 1]!)
    ) {
      const word = /^[\w$]+/.exec(source.slice(i))![0];
      const after = /^\s*:\s*/.exec(source.slice(i + word.length));
      if (word === key)
        return after ? i + word.length + after[0].length : "other";
      i += word.length - 1;
    }
  }
  return undefined;
}

/** Insert `item` as the last element of the array or last property of the object between `open` and `close`. */
function insertItem(source: string, open: number, close: number, item: string) {
  const inner = source.slice(open + 1, close);
  if (inner.trim() === "") {
    const pad = source[open] === "{" ? " " : "";
    return `${source.slice(0, open + 1)}${pad}${item}${pad}${source.slice(close)}`;
  }
  const last = open + 1 + inner.trimEnd().length;
  const comma = source[last - 1] === ",";
  const indent = /^[ \t]*/.exec(
    source.slice(source.lastIndexOf("\n", last - 1) + 1),
  )![0];
  const text = inner.includes("\n")
    ? `${comma ? "" : ","}\n${indent}${item}${source.slice(last, close).includes("\n") ? "," : ""}`
    : `${comma ? " " : ", "}${item}`;
  return source.slice(0, last) + text + source.slice(last);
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

/**
 * Add `item` to the array (`shape` `"array"`) or object (`"object"`, `item` is
 * `key: value`) found by following `path` through the object literal that
 * `call(` takes, creating what is missing. Returns the new source, or
 * `undefined` when `call` is absent, a property on the path is not a literal,
 * or the result does not parse.
 */
export function addToCall(
  source: string,
  call: string,
  path: string[],
  item: string,
  shape: "array" | "object",
): string | undefined {
  const match = new RegExp(`\\b${call}\\s*\\(\\s*\\{`).exec(source);
  if (!match) return undefined;
  let open = match.index + match[0].length - 1;
  for (let step = 0; step < path.length; step++) {
    const close = closing(source, open);
    if (close === undefined) return undefined;
    const key = path[step]!;
    if (new RegExp(`["'\`]${key}["'\`]\\s*:`).test(source.slice(open, close)))
      return undefined;
    const at = property(source, open, close, key);
    if (at === "other") return undefined;
    if (at === undefined) {
      // A spread may already hold the key; adding it after would override it.
      if (source.slice(open, close).includes("...")) return undefined;
      const next = insertItem(
        source,
        open,
        close,
        created(path.slice(step), item, shape),
      );
      return parses(next) ? next : undefined;
    }
    const last = step === path.length - 1;
    if (source[at] !== (last ? (shape === "array" ? "[" : "{") : "{"))
      return undefined;
    if (last) {
      const end = closing(source, at);
      if (end === undefined) return undefined;
      const next = insertItem(source, at, end, item);
      return parses(next) ? next : undefined;
    }
    open = at;
  }
  return undefined;
}

const IMPORT = /^import\s(?:[^;]*?\sfrom\s)?["'][^"']+["'];?[ \t]*$/gm;

/** Add an `import` line after the file's last import, or at its top. */
export function addImport(source: string, line: string): string {
  if (source.includes(line)) return source;
  let end = 0;
  for (const match of source.matchAll(IMPORT))
    end = match.index + match[0].length;
  return end === 0
    ? `${line}\n${source}`
    : `${source.slice(0, end)}\n${line}${source.slice(end)}`;
}
