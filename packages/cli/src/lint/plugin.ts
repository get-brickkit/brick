import { fileRules, PRESETS, resolveRules, rules } from "./presets";
import { declaredConfig } from "./rules/declared-config";
import { resolveProject, type LintPreset, type LintSeverity } from "../config";
import { projectRules } from "./project";

const FILES = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"];

interface FlatConfig {
  name: string;
  files?: string[];
  ignores?: string[];
  plugins: Record<string, unknown>;
  settings?: Record<string, unknown>;
  rules: Record<string, LintSeverity>;
}

/** The ESLint flat-config plugin; oxlint loads the same object through `jsPlugins`. */
export const brick = {
  meta: { name: "brick" },
  // `declared-config` is an app rule: it works on the bundle that `brick lint` makes, and does nothing in an editor.
  rules: { ...rules, "declared-config": declaredConfig },
  configs: {} as Record<LintPreset, FlatConfig> & {
    /** Presets, rule settings, ignores and paths from brick.config.ts, as an ESLint flat-config array. */
    fromProject: typeof fromProject;
  },
};

for (const name of Object.keys(PRESETS) as LintPreset[])
  brick.configs[name] = {
    name: `brick/${name}`,
    plugins: { brick },
    rules: fileRules(resolveRules([name])),
  };

async function fromProject(
  options: { cwd?: string; config?: string } = {},
): Promise<FlatConfig[]> {
  const { rules, settings, ignore } = projectRules(
    await resolveProject(options.config, options.cwd),
  );
  return [
    {
      name: "brick/project",
      files: FILES,
      ignores: ignore,
      plugins: { brick },
      settings: { brick: settings },
      rules,
    },
  ];
}
brick.configs.fromProject = fromProject;
