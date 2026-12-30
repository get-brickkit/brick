// Preloaded with `node --import`: `@effect/platform-node` is not installed.
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@effect/platform-node/"))
    throw Object.assign(new Error("Cannot find package " + specifier), { code: "ERR_MODULE_NOT_FOUND" });
  return next(specifier, context);
}`),
);
