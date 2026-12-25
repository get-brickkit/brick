import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { PROJECT_DEFAULTS } from "../../src/config";
import { runFileRules, type LintMessage } from "../../src/lint/run";
import { tempDir } from "../helpers";

export interface Case {
  file: string;
  code: string;
  /** How many reports the rule makes on this file (0 for valid code). */
  errors: number;
  /** The file after `--fix`, for fixable rules. */
  output?: string;
}

/** Lint each case as its own file in one project, with only `rule` on. */
export function lintCases(
  rule: string,
  cases: Omit<Case, "errors">[],
  options?: {
    listedConfig?: string[];
    verbs?: string[];
    /** Links to make, each to its target as written. */
    links?: Record<string, string>;
  },
) {
  const root = realpathSync(tempDir("brick-lint-test"));
  for (const { file, code } of cases) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), code);
  }
  for (const [link, target] of Object.entries(options?.links ?? {}))
    symlinkSync(target, join(root, link));
  const run = (fix?: boolean): LintMessage[] =>
    runFileRules({
      root,
      rules: { [`brick/${rule}`]: "error" },
      settings: {
        root,
        ...PROJECT_DEFAULTS,
        listedConfig: options?.listedConfig,
        verbs: options?.verbs,
      },
      fix,
    });
  const messages = run();
  const outputs = cases.some((c) => c.output !== undefined)
    ? (run(true),
      Object.fromEntries(
        cases.map((c) => [c.file, readFileSync(join(root, c.file), "utf8")]),
      ))
    : {};
  return {
    messages,
    count: (file: string) => messages.filter((m) => m.file === file).length,
    output: (file: string) => outputs[file],
  };
}
