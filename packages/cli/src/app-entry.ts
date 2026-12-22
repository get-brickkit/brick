import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Brick from "@brickkit/core";
import { exportedApp, requireBrickApp } from "./app-guard";
import { ConfigError } from "./config";

/**
 * Import an app entry and return the app it exports, as its default export or as `app`.
 *
 * @throws When the file does not exist, or it exports two different apps.
 */
export async function importEntry(entry: string): Promise<unknown> {
  const file = resolve(entry);
  if (!existsSync(file))
    throw new ConfigError(`[Brick-TS] Error: Entry file not found: ${file}`);
  return exportedApp(await import(pathToFileURL(file).href));
}

/**
 * Import an app entry to inspect it: to build it, or to read its routes. The app
 * is not run, so what creating it opened is released here: a workflow
 * engine or event dispatcher holds connections that would keep the command
 * from exiting.
 */
export async function loadBrickApp(entry: string): Promise<Brick.App> {
  const app = requireBrickApp(await importEntry(entry));
  await app.events?.stop();
  return app;
}
