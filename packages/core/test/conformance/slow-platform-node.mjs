// Preloaded with `node --import`: `@effect/platform-node` takes its time to load, and the event loop goes on.
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(specifier, context, next) {
  const found = await next(specifier, context);
  if (specifier !== "@effect/platform-node/NodeWS" || context.parentURL.startsWith("data:")) return found;
  const code = "await new Promise((resolve) => setTimeout(resolve, 300)); export * from " + JSON.stringify(found.url);
  return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
}`),
);
