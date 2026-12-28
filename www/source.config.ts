import { defineConfig } from "fumadocs-mdx/config";
import { createShikiHighlighter } from "fumadocs-core/highlight/shiki";
import { remarkMdxMermaid } from "fumadocs-core/mdx-plugins";
import { rehypeCodeFromHighlighter } from "fumadocs-core/mdx-plugins/rehype-code.core";
import { createHighlighter, createJavaScriptRegexEngine } from "shiki";
import { remarkDocsMarkdown } from "./src/lib/docs-markdown";
import { codeThemes } from "./src/lib/code-theme";

// Highlights, the default of Fumadocs, cannot read the TextMate scopes of our
// themes. Import Shiki here, not in the function: Vite cannot load a module for
// this file any more when the first page asks for the highlighter.
const highlighter = createShikiHighlighter(
  () =>
    createHighlighter({
      themes: [],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    }),
  { themes: codeThemes, defaultColor: false },
);

export default defineConfig({
  mdxOptions: {
    // Mermaid runs last so the docs markdown plugin still sees the plain fence.
    remarkPlugins: [remarkDocsMarkdown, remarkMdxMermaid],
    rehypeCodeOptions: false,
    rehypePlugins: (plugins) => [
      () =>
        rehypeCodeFromHighlighter(
          ({ transformers }) => highlighter.override({ transformers }),
          { tokens: "html" },
        ),
      ...plugins,
    ],
  },
});
