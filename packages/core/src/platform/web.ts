import { serve as serveOnBun } from "./bun";
import type { Platform } from "./types";

const none: Platform["serve"] = () => {
  throw new Error(
    "Brick: this runtime has no server of its own, so listen() is not available. Give app.fetch to the server of your host: export default { fetch: app.fetch }.",
  );
};

/** A bundle that names neither Bun nor Node gets this file, and still may run on Bun. */
export const serve: Platform["serve"] =
  typeof process !== "undefined" && process.versions?.bun ? serveOnBun : none;
