import { remark } from "remark";
import { fileURLToPath } from "node:url";
import remarkMdx from "remark-mdx";
import remarkGfm from "remark-gfm";
import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import { visit } from "unist-util-visit";
import { z } from "zod";
import {
  docsMarkdownOptions,
  remarkDocsMarkdown,
} from "../src/lib/docs-markdown";

/**
 * Throws when Markdown that is served still holds a JSX element, such as a raw
 * `<Tabs>`. It reads plain Markdown: a twin is not MDX, so braces and `<` in its
 * prose are text, and a component shows up as an HTML or text node that starts with a capital tag name.
 */
export function assertRendered(markdown: string) {
  visit(remark().use(remarkGfm).parse(markdown), (node) => {
    if (node.type !== "html" && node.type !== "text") return;
    const jsx = node.value.match(/^<\/?[A-Z][A-Za-z]*/);
    if (jsx) throw new Error(`Unrendered ${jsx[0]}> in documentation markdown`);
  });
}

export function renderDocsMarkdown(content: string) {
  const processor = remark()
    .use(remarkMdx)
    .use(remarkGfm)
    .use(remarkDocsMarkdown)
    .use(remarkLLMs, {
      ...docsMarkdownOptions,
      _data: true,
    });
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const file = processor.processSync(body);
  const markdown = z.string().parse(file.data.markdown);
  assertRendered(markdown);
  return markdown;
}

if (import.meta.main) {
  let count = 0;
  for (const dir of ["docs", "blog"]) {
    const root = new URL(`../content/${dir}/`, import.meta.url);
    for await (const path of new Bun.Glob("**/*.mdx").scan(
      fileURLToPath(root),
    )) {
      try {
        renderDocsMarkdown(await Bun.file(new URL(path, root)).text());
        count++;
      } catch (error) {
        throw new Error(`Cannot render ${dir} page ${path}`, { cause: error });
      }
    }
  }
  if (count === 0)
    throw new Error("No docs pages found for markdown validation.");
  console.log(`Validated markdown for ${count} docs pages.`);
}
