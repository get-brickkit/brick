import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrickApp } from "@brickkit/core";
import { requireBrickApp } from "./app-guard";
import { ConfigError } from "./config";

/**
 * Import an app entry and return its default export.
 *
 * @throws When the file does not exist.
 */
export async function importEntry(entry: string): Promise<unknown> {
  const file = resolve(entry);
  if (!existsSync(file))
    throw new ConfigError(`[Brick-TS] Error: Entry file not found: ${file}`);
  return (await import(pathToFileURL(file).href)).default;
}

/**
 * Import an app entry to inspect it: to build it, or to read its routes. The app
 * is not run, so what creating it opened is released here: a workflow
 * engine or event dispatcher holds connections that would keep the command
 * from exiting.
 */
export async function loadBrickApp(entry: string): Promise<BrickApp> {
  const app = requireBrickApp(await importEntry(entry));
  await app.events?.stop();
  return app;
}
