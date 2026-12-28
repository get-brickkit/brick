import type { Plugin } from "vite";
import { icons } from "@iconify-json/hugeicons/icons.json" with { type: "json" };
import { fileURLToPath } from "node:url";

/** The Hugeicon for each icon that the Fumadocs layouts draw. */
const HUGEICONS: Record<string, string> = {
  check: "tick-02",
  "chevron-down": "arrow-down-01",
  "chevron-left": "arrow-left-01",
  "chevron-right": "arrow-right-01",
  "chevron-up": "arrow-up-01",
  "chevrons-up-down": "unfold-more",
  "circle-check": "checkmark-circle-02",
  "circle-exclamation-point": "alert-circle",
  "circle-x": "cancel-circle",
  clipboard: "copy-01",
  copy: "copy-01",
  "copy-check": "tick-02",
  ellipsis: "more-horizontal",
  "external-link": "link-square-02",
  file: "file-01",
  folder: "folder-01",
  "folder-open": "folder-open",
  hash: "grid",
  house: "home-01",
  info: "information-circle",
  languages: "translate",
  lightbulb: "bulb",
  link: "link-01",
  "message-circle": "message-01",
  monitor: "computer",
  moon: "moon-02",
  "panel-left": "sidebar-left",
  search: "search-01",
  "square-pen": "pencil-edit-02",
  sun: "sun-03",
  "text-align-start": "left-to-right-list-bullet",
  "triangle-exclamation-point": "alert-02",
  x: "cancel-01",
  "zoom-in": "zoom-in-area",
  "zoom-out": "zoom-out-area",
};
const ID = "\0docs-icon:";

/** Fumadocs brings its own copy of Lucide. This puts Hugeicons in its place. An icon that is not in the list stays. */
export function docsIcons(): Plugin {
  const component = fileURLToPath(
    new URL("../src/components/icons.tsx", import.meta.url),
  );
  return {
    name: "docs-icons",
    enforce: "pre",
    resolveId(source) {
      const name =
        /\/vendor\/lucide-react\/dist\/esm\/icons\/([\w-]+)\.js$/.exec(
          source,
        )?.[1];
      if (name && HUGEICONS[name]) return ID + name;
    },
    load(id) {
      if (!id.startsWith(ID)) return;
      const name = HUGEICONS[id.slice(ID.length)]!;
      const icon = (icons as Record<string, { body: string }>)[name];
      if (!icon) throw new Error(`Hugeicons has no icon "${name}".`);
      // The svg sets the fill: a note in the docs fills its icon.
      const body = icon.body.replaceAll(' fill="none"', "");
      return `import { hugeicon } from ${JSON.stringify(component)};
export default hugeicon(${JSON.stringify(`<g class="pop">${body}</g>`)});`;
    },
  };
}
