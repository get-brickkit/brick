import { createServerFn } from "@tanstack/react-start";

import { once } from "./once";
import { slugsToMarkdownPath, source } from "./source";

const askIndex = createServerFn({ method: "GET" }).handler(async () => ({
  pageTree: await source.serializePageTree(source.getPageTree()),
  /** What a page shows around its content, by its slugs joined with `/`. */
  pages: Object.fromEntries(
    source.getPages().map((page) => [
      page.slugs.join("/"),
      {
        title: page.data.title,
        description: page.data.description ?? "",
        url: page.url,
        markdownUrl: slugsToMarkdownPath(page.slugs),
        path: page.path,
        lastModified: page.data.lastModified?.toISOString(),
      },
    ]),
  ),
}));

/** The sidebar and the list of pages. With it, opening a page only needs the file of that page. */
export const loadDocsIndex = once(() => askIndex());
