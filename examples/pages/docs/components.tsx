/**
 * Components the docs can use besides the dashboard's own. A component is a
 * function `(h, props, children, docs)` that returns a view built with `h`, the
 * dashboard's Effect UI builder. The dashboard bundles this file, so it can
 * import anything the project has. Export them by name.
 */
import type { DocsComponent } from "@brickkit/cli/dashboard";

const COLORS: Record<string, string> = {
  GET: "text-blue-600",
  POST: "text-green-600",
  PATCH: "text-amber-600",
  DELETE: "text-red-600",
};

export const Endpoint: DocsComponent<{
  method: string;
  path: string;
  note?: string;
}> = (h, { method, path, note }) =>
  h.div
    .class("my-2 flex items-center gap-3 rounded-lg border px-3 py-2 text-sm")
    .children(
      h.b.class(`min-w-14 ${COLORS[method] ?? ""}`).children(method),
      h.code(path),
      note ? h.span.class("opacity-70").children(note) : null,
    );

export const components = { Endpoint };
