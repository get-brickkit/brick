import type { BunPlugin } from "bun";
import type { CompileTrim } from "./config";

/** How code names a feature of Bun. */
interface Naming {
  /** `Bun.<name>`, or the name taken out of `Bun` or the module "bun". */
  readonly bun?: readonly string[];
  /** Counts wherever it stands, as a global or a method does: `globalThis[name]` has its name in some text. */
  readonly patterns?: readonly string[];
  readonly modules?: readonly string[];
  /** A wider name of `build.trim` that holds this one. */
  readonly partOf?: string;
}

/**
 * The names of `build.trim.remove` that save at least 0.1 MB of an executable,
 * measured with Bun 1.5.0, the largest first, and how to see that an app has a
 * use for one. A name may stay out of the list without harm; one that is listed
 * and used makes a call throw, so a doubt keeps it out.
 */
const FEATURES: Readonly<Record<string, Naming>> = {
  ffi: { bun: ["FFI"], modules: ["bun:ffi"], partOf: "native-code" },
  image: { bun: ["Image"], patterns: ["\\.image\\s*(?:\\?\\.\\s*)?\\("] },
  temporal: { patterns: ["\\bTemporal\\b", "\\btoTemporalInstant\\b"] },
  color: { bun: ["color"] },
  "html-rewriter": { patterns: ["\\bHTMLRewriter\\b"] },
  shell: { bun: ["$"] },
  // `http3: true` of `Bun.serve`, `protocol: "http3"` or `"h3"` of `fetch`, and `node:quic`.
  http3: {
    patterns: ["\\bhttp3\\b", "[\"'`]h3[\"'`]"],
    modules: ["node:quic"],
  },
  archive: { bun: ["Archive"] },
  diff: { bun: ["diff"] },
  sql: { bun: ["sql", "SQL", "postgres"] },
};

/** What the transpiler writes for the global `Bun`: in a text or a comment it stays `Bun`. */
const BUN = "__brickBun__";
/** The module "bun" where it is the same object as the global. */
const REQUIRED =
  /\(await import\(["'`]bun["'`]\)\)|(?:\bawait import|\brequire)\(["'`]bun["'`]\)/g;
/** `{ sql, $: run }`, taken out of `Bun` or imported from "bun". After a comma a default may stand before it. */
const NAMES =
  /(?<!,\s*)\{([^{}]*)\}\s*(?:=\s*__brickBun__(?![\w$]|\s*[.[]|\s*\?\.)|from\s*["'`]bun["'`])/g;
/** One name of such a list. Not `...rest`, `[computed]` or `default`. */
const NAME = /^\s*(?!default\b)([\w$]+)\s*(?:(?::|=|as\s)[^,]*)?$/;
/**
 * `Bun` or the module "bun" as a value: what is used of it may then stand
 * anywhere. Also a call with "bun", as a bundler gives `require` a name.
 */
const VALUE =
  /(?<!typeof (?:\(0, )?)__brickBun__(?!\??\.(?!default\b)[\w$])|\bfrom\s*["'`]bun["'`]|(?:(?<![.\w$])[\w$]+|\))\(["'`]bun["'`]\)/;

const literal = (text: string) => text.replace(/[$.]/g, "\\$&");

const MATCHERS = Object.entries(FEATURES).map(([feature, naming]) => {
  const { bun = [], patterns = [], modules = [] } = naming;
  const all = [
    ...patterns,
    ...modules.map((name) => `["'\`]${name}["'\`]`),
    ...(bun.length
      ? [`${BUN}\\??\\.(?:${bun.map(literal).join("|")})(?![\\w$])`]
      : []),
  ];
  return {
    feature,
    pattern: new RegExp(all.join("|")),
    ofBun: bun.length > 0,
  };
});

const SCRIPT = /^(?:js|jsx|ts|tsx)$/;

/**
 * `source` without comments and types, and with `BUN` for each use of the
 * global. A file that the transpiler refuses is read as it is, where each `Bun`
 * may be the global.
 */
function read(source: string, loader: string) {
  try {
    return new Bun.Transpiler({
      loader: loader as Bun.JavaScriptLoader,
      // As the build does: the executable reads NODE_ENV when it runs.
      target: "bun",
      define: {
        "process.env.NODE_ENV": "process.env.NODE_ENV",
        Bun: BUN,
        "globalThis.Bun": BUN,
      },
      // A CommonJS file that Bun bundled is one function that nothing in it calls.
      deadCodeElimination: false,
    }).transformSync(source);
  } catch {
    // It refuses some files that the bundler takes.
  }
  return source.replace(/(?<![\w$])Bun(?![\w$])/g, BUN);
}

/** The features that `source` names. */
function namedIn(source: string, loader: string): string[] {
  const code = read(source, loader)
    // `self.Bun`, `window.Bun` and the like are the global too.
    .replace(/(?<![\w$])[\w$]+\??\.Bun(?![\w$])/g, BUN)
    .replace(REQUIRED, BUN)
    // Each name of a list, written as a member.
    .replace(NAMES, (list: string, inside: string) => {
      const names = inside.split(",").filter((part) => part.trim());
      const matches = names.map((part) => NAME.exec(part)?.[1]);
      return matches.every(Boolean)
        ? matches.map((name) => `${BUN}.${name}`).join(" ")
        : list;
    });
  const whole = VALUE.test(code);
  return MATCHERS.filter(
    ({ pattern, ofBun }) => (whole && ofBun) || pattern.test(code),
  ).map(({ feature }) => feature);
}

/**
 * Reads every file that a build loads, those of dependencies too, to tell which
 * features of Bun none of them names. `plugin` stands before the app's plugins,
 * and answers nothing. What Bun's compiler gets is not changed: this only tells.
 */
export function bunFeatures({ allow = [], remove = [] }: CompileTrim) {
  const named = new Set<string>();
  const plugin: BunPlugin = {
    name: "brick:bun-features",
    setup(build) {
      build.onLoad({ filter: /.*/ }, async ({ path, loader }) => {
        // Data and assets name nothing, and may be large. Bun calls a file
        // that it copies, such as `data.bin`, "js" here.
        if (
          !SCRIPT.test(loader) ||
          (loader === "js" && !/\.[cm]?js$/.test(path))
        )
          return undefined;
        // It may be a module that only a plugin of the app has, or too large
        // for one text. This only tells, so it never stops a build.
        const source = await Bun.file(path)
          .text()
          .catch(() => "");
        for (const feature of namedIn(source, loader)) named.add(feature);
        return undefined;
      });
    },
  };
  const unnamed = () => {
    // With the interpreter the executable also runs code that no build sees.
    if (allow.includes("interpreter")) return [];
    const set = [...allow, ...remove];
    return Object.entries(FEATURES)
      .filter(
        ([feature, { partOf }]) =>
          !named.has(feature) &&
          !set.includes(feature) &&
          !(partOf && set.includes(partOf)),
      )
      .map(([feature]) => feature);
  };
  return { plugin, unnamed };
}
