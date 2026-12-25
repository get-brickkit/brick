import { relative, sep } from "node:path";
import type { BrickSettings } from "./ast";
import { ConfigError, type LintSeverity, type LoadedConfig } from "../config";
import { fileRules, resolveRules } from "./presets";

/** Rules, settings and ignores of a project, shared by brick lint and both linters. */
export function projectRules(project: LoadedConfig) {
  const lint = project.config.lint ?? {};
  let resolved: Record<string, LintSeverity>;
  try {
    resolved = resolveRules(lint.presets, lint.rules);
  } catch (error) {
    throw new ConfigError(
      `brick.config.ts: lint.rules: ${(error as Error).message}`,
    );
  }
  const from = (path: string) =>
    relative(project.root, path).split(sep).join("/") || ".";
  const settings: BrickSettings = {
    root: project.root,
    services: from(project.services),
    generated: from(project.generated),
    verbs: lint.verbs,
  };
  return {
    resolved,
    rules: fileRules(resolved),
    settings,
    ignore: [...(lint.ignore ?? []), `${settings.generated}/**`],
  };
}
