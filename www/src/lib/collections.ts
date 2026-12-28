// Apart from `source.ts` and `blog.ts`, because the browser runs all of this
// module to get the content of a page.
import { defineDocs } from "fumadocs-mdx/macro";
import { pageSchema } from "fumadocs-core/source/schema";
import { z } from "zod";
import { docsMarkdownOptions } from "./docs-markdown";

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    lastModified: true,
    schema: pageSchema.extend({
      // A draft is a planned page with no content yet. It is left out of the
      // sidebar, search, the sitemap, llms.txt, and the build.
      draft: z.boolean().default(false),
      // `checked` makes `bun run docs:check` typecheck the page's ts blocks.
      snippets: z.literal("checked").optional(),
      // The label in the sidebar, when it should differ from the page's title.
      // The four tab index pages read "Overview" there and say which tab in
      // their title, for the browser tab, search and `llms.txt`.
      sidebarTitle: z.string().optional(),
    }),
    postprocess: {
      includeProcessedMarkdown: docsMarkdownOptions,
    },
  },
});

export const blog = defineDocs({
  dir: "content/blog",
  docs: {
    lastModified: true,
    postprocess: {
      includeProcessedMarkdown: docsMarkdownOptions,
    },
    schema: pageSchema.extend({
      description: z.string(),
      date: z.iso.date(),
      category: z.enum(["release", "guide"]),
      author: z.string().default("BrickKit team"),
      version: z.string().optional(),
      snippets: z.literal("checked").optional(),
    }),
  },
});

export const docsClient = docs.client();
export const blogClient = blog.client();
