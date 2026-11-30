import { copyFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { sharedModules } from "./shared-modules";
import { assetUrl } from "../src/dashboard-protocol";

// Bundles the Effect UI dashboard (dashboard/) into dashboard-dist/, which the
// package ships and `brick dev` serves. kit.js, the UI kit extensions import
// as `@brickkit/cli/dashboard`, is a second entry of the same build, and so is
// every public module of effect, @effect/ui and @effect/ui-kit: the project's
// own extension imports those by name, and the page's import map points them
// here, so the extension and the dashboard share one copy.
await build({
  configFile: fileURLToPath(
    new URL("../dashboard/vite.config.ts", import.meta.url),
  ),
  logLevel: "warn",
});

const out = (name: string) =>
  fileURLToPath(new URL(`../dashboard-dist/${name}`, import.meta.url));

// The specifiers the shell's import map names and the extension bundler leaves
// external, each with the file that serves it.
const modules = Object.fromEntries([
  ["@brickkit/cli/dashboard", "kit.js"],
  ...sharedModules().map((module) => [module.specifier, module.file]),
]);
await writeFile(out("modules.json"), `${JSON.stringify(modules, null, 2)}\n`);

// The CLI compiles an extension's Tailwind classes against the same tokens.
await copyFile(
  fileURLToPath(new URL("../dashboard/theme.css", import.meta.url)),
  out("theme.css"),
);
console.log(
  `Dashboard built into dashboard-dist/ (${Object.keys(modules).length} shared modules, e.g. ${assetUrl("kit.js")})`,
);
