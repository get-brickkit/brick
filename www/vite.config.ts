import react from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import mdx from "fumadocs-mdx/vite";
import { nitro } from "nitro/vite";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { docsPagePaths } from "./scripts/docs-pages.ts";
import { tutorialPagePaths } from "./scripts/tutorial-pages.ts";
import { redirects } from "./src/lib/redirects.ts";

// Every docs page is prerendered.
const docsPages = docsPagePaths(
  fileURLToPath(new URL("./content/docs", import.meta.url)),
);

// Every lesson is prerendered. `/tutorial` itself moves on to the lesson the
// learner left off at, which only the browser knows, so the server answers it.
const tutorialPages = tutorialPagePaths(
  fileURLToPath(new URL("./content/tutorial", import.meta.url)),
);

// The crawler saves each linked URL as text, which corrupts images and zips.
const isPublicFile = (path: string) =>
  statSync(fileURLToPath(new URL(`./public${path}`, import.meta.url)), {
    throwIfNoEntry: false,
  })?.isFile() ?? false;

export default defineConfig({
  define: {
    "import.meta.env.VITE_BETA_SITE": JSON.stringify(
      String(process.env.WORKERS_CI_BRANCH === "beta"),
    ),
  },
  server: {
    port: 3000,
  },
  plugins: [
    {
      name: "docs-markdown-routes",
      configureServer(server) {
        server.middlewares.use((request, _response, next) => {
          // Nitro otherwise treats .md routes as static assets in development.
          if (
            request.url?.split(/[?#]/, 1)[0].match(/^\/(docs|blog)\/.*\.md$/)
          ) {
            request.headers.accept = `${request.headers.accept ?? "*/*"}, text/html;q=0`;
          }
          next();
        });
      },
    },
    mdx(),
    tailwindcss(),
    tanstackStart({
      pages: [...docsPages, ...tutorialPages].map((path) => ({ path })),
      prerender: {
        enabled: true,
        failOnError: true,
        // `.html` files, not `path/index.html`. A directory index is also the
        // response for the trailing-slash URL, so both forms would be 200.
        autoSubfolderIndex: false,
        // Markdown stays on the server. Hash and query variants write the same
        // file as the page; concurrent writes truncate it (core came out empty).
        filter: (page) => {
          if (page.path.includes("#") || page.path.includes("?")) return false;
          const path = page.path.split(/[?#]/)[0] ?? "";
          if (path.endsWith(".md")) return false;
          if (path.length > 1 && path.endsWith("/")) return false;
          if (path === "/tutorial") return false;
          if (isPublicFile(path)) return false;
          return !Object.hasOwn(redirects, path);
        },
        onSuccess: ({ page, html }) => {
          if (html.length === 0) {
            throw new Error(
              `Prerender produced an empty document for ${page.path}`,
            );
          }
        },
      },
    }),
    react(),
    nitro({
      preset: "cloudflare_module",
      // Prerendering starts this server and stops it with SIGTERM. Through the
      // preset's `npx wrangler`, the signal stops npx but not wrangler on Linux,
      // so wrangler keeps the build output open and Cloudflare's build never ends.
      commands: { preview: "node_modules/.bin/wrangler --cwd ./ dev" },
      // @ts-expect-error nitro runtime trace configuration
      externals: {
        inline: ["tslib"],
      },
      handlers: [
        {
          route: "/**",
          middleware: true,
          handler: fileURLToPath(
            new URL("./server/redirects.ts", import.meta.url),
          ),
        },
      ],
      hooks: {
        "build:before"(nitro) {
          // Static files are inserted ahead of other middleware. Redirects have
          // to run first, or a prerendered page answers its slash URL with 200.
          const middleware = nitro.routing.globalMiddleware;
          const index = middleware.findIndex((entry) =>
            entry.handler
              .replaceAll("\\", "/")
              .endsWith("/server/redirects.ts"),
          );
          if (index > 0) {
            const [entry] = middleware.splice(index, 1);
            if (entry) middleware.unshift(entry);
          }
        },
      },
    }),
  ],
  resolve: {
    tsconfigPaths: true,
  },
});
