import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { sharedModules } from "../scripts/shared-modules";
import { ASSETS, ROUTES } from "../src/dashboard-protocol";

const here = fileURLToPath(new URL(".", import.meta.url));

// Builds the dashboard into ../dashboard-dist with stable file names, which the
// CLI serves at /assets/. Fonts and other assets keep their own names. The API
// reference and the docs are separate chunks loaded on first use; the CLI
// serves plain file names only, so chunks are not put in a folder. A chunk's
// name carries its hash and ends in `.chunk.js`, which tells the CLI browsers
// may keep it for good (`serveAsset` in src/dev-dashboard.ts).
//
// Besides the app and `kit.js` (what `@brickkit/cli/dashboard` is), every
// public module of effect, @effect/ui and @effect/ui-kit is an entry of its
// own (`effect--_schema.js`), which the page's import map hands to the
// project's extension, so the extension and the dashboard share one copy.
const shared = Object.fromEntries(
  sharedModules().map((module) => [
    module.file.replace(/\.js$/, ""),
    module.specifier,
  ]),
);

export default defineConfig({
  root: here,
  // The CLI serves the build under /assets/, so asset URLs in CSS must too.
  base: `${ROUTES.assets.path}/`,
  plugins: [tailwindcss()],
  resolve: {
    alias: { "@": here.replace(/\/$/, "") },
  },
  build: {
    outDir: fileURLToPath(new URL("../dashboard-dist", import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        // `ASSETS.app`
        app: fileURLToPath(new URL("./main.ts", import.meta.url)),
        // `@brickkit/cli/dashboard` for extensions; it shares chunks with the
        // app, so both use one copy of each component.
        kit: fileURLToPath(new URL("./kit.ts", import.meta.url)),
        ...shared,
      },
      // Keep every entry's exports: extensions import them.
      preserveEntrySignatures: "exports-only",
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name]-[hash].chunk.js",
        assetFileNames: (asset) =>
          asset.names.includes("main.css") ? ASSETS.appCss : "[name][extname]",
      },
    },
  },
});
