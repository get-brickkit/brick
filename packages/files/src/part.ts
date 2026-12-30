// The files of an app, as a part of it: their drivers, and the route of the links that a local one signs.
import { DuplicateNameError } from "@brickkit/core";
import { configsOf, type UsedPart } from "@brickkit/core/part";
import { Clock, Effect, Layer } from "effect";
import { LOCAL_FILES_ROUTE, localFilesRoute } from "./file-storage";
import type { AnyFiles } from "./files";

const warned = new WeakSet<object>();

/**
 * The directories the app serves signed links from: those of the files it uses
 * that were made with a local driver, and no others. Checks each driver, and
 * warns once about a local one in production.
 */
function localFilesOf(used: readonly AnyFiles[]) {
  const found: { name: string; dir: string }[] = [];
  for (const { name, driver } of used) {
    if (!driver) continue;
    driver.check?.();
    if (!driver.local) continue;
    found.push({ name, dir: driver.local });
    if (process.env.NODE_ENV === "production" && !warned.has(driver)) {
      warned.add(driver);
      console.warn(
        `[Brick-TS] A file storage stores files in the local directory ${driver.local} while NODE_ENV is production. Set local only for development and tests.`,
      );
    }
  }
  return found;
}

export const FILES_PART: UsedPart<AnyFiles> = {
  name: "files",
  part: (used) => {
    const byName = new Map<string, AnyFiles>();
    for (const named of used) {
      if (byName.has(named.name))
        throw new DuplicateNameError(
          `Brick: two files are named "${named.name}". Give each files(name) its own, or share one between the services.`,
        );
      byName.set(named.name, named);
    }
    const localFiles = localFilesOf(used);
    const dirs = new Set(localFiles.map(({ dir }) => dir));
    const drivers = used.flatMap((named) =>
      named.driver ? [Layer.succeed(named)(named.driver)] : [],
    );
    const [first, ...rest] = drivers;
    return {
      ...(first && { layer: Layer.mergeAll(first, ...rest) }),
      configs: used.flatMap(({ driver }) => configsOf(driver)),
      needs: {
        files: used.filter(({ driver }) => !driver),
        localFiles,
      },
      ...(dirs.size && {
        routes: [
          {
            method: "GET" as const,
            path: LOCAL_FILES_ROUTE,
            handle: (request: Request) =>
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                Effect.promise(() => localFilesRoute(dirs)(request, now)),
              ),
          },
        ],
      }),
    };
  },
};
