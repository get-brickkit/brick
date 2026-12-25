// The project structure's file names, shared by the manifest and the lint.
// A leaf: the lint plugin bundles it to run under Node.

/** Definition file kinds: `<name>.<kind>.ts`. */
export const DEFINITION_KINDS = [
  "service",
  "events",
  "resource",
  "table",
  "action",
  "command",
  "tool",
  "webhook",
  "socket",
  "listener",
  "schedule",
  "workflow",
  "step",
] as const;
export type DefinitionKind = (typeof DEFINITION_KINDS)[number];

/** Where each kind sits below a service folder (`services/<service>/<folder>/`). */
export const SERVICE_FOLDERS: Partial<Record<DefinitionKind, string>> = {
  action: "actions",
  tool: "tools",
  webhook: "webhooks",
  socket: "sockets",
  listener: "listeners",
  schedule: "schedules",
  workflow: "workflows",
  step: "workflows",
  table: "tables",
};

/** The folder of a service's resources: `services/<service>/resources/<resource>/`. */
export const RESOURCES_FOLDER = "resources";

/** Where a resource's own actions and commands sit below `resources/<resource>/`. */
export const RESOURCE_FOLDERS = {
  action: "actions",
  command: "commands",
} as const;

/** The extensions a definition file may have. */
export const DEFINITION_EXTENSIONS = ["ts", "tsx", "mts", "js", "jsx", "mjs"];

/** A definition file name: the name, then the kind, then the extension. */
export const DEFINITION_FILE = new RegExp(
  `^(.*)\\.(${DEFINITION_KINDS.join("|")})\\.(${DEFINITION_EXTENSIONS.join("|")})$`,
);

/** A test file name: `*.test.ts`, `*.spec.mjs` and the like. */
export const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** Whether a path from the project root is a test file, or in a folder of tests. No lint rule checks those. */
export const isTest = (path: string) =>
  TEST_FILE.test(path) || /(^|\/)(test|tests|__tests__)\//.test(path);

/** The generated file that imports every definition file. */
export const MANIFEST_FILE = "services.gen.ts";
