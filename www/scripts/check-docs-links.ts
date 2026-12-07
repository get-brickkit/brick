import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { remark } from "remark";
import remarkMdx from "remark-mdx";
import remarkGfm from "remark-gfm";
import { remarkHeading } from "fumadocs-core/mdx-plugins";
import { visit } from "unist-util-visit";
import { docsPageFiles } from "./docs-pages";

type Link = { target: string; heading: string };
type Page = { ids: Set<string>; links: Link[] };

const processor = remark().use(remarkMdx).use(remarkGfm).use(remarkHeading);

/**
 * The heading ids of a page, as Fumadocs generates them, and every internal
 * link in it with the heading it sits under.
 */
function readPage(source: string): Page {
  const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const file = { data: {} };
  const tree = processor.parse(body);
  processor.runSync(tree, file as never);
  const ids = new Set<string>();
  const links: Link[] = [];
  let heading = "(top of page)";
  visit(tree, (node) => {
    if (node.type === "heading") {
      heading = "";
      visit(node, (child) => {
        if ("value" in child && typeof child.value === "string")
          heading += child.value;
      });
      const id = (node.data?.hProperties as { id?: string } | undefined)?.id;
      if (id) ids.add(id);
    }
    if (node.type === "link" && "url" in node) {
      links.push({ target: node.url, heading });
    }
    if (
      node.type === "mdxJsxFlowElement" ||
      node.type === "mdxJsxTextElement"
    ) {
      for (const attr of node.attributes) {
        if (
          attr.type === "mdxJsxAttribute" &&
          attr.name === "href" &&
          typeof attr.value === "string"
        ) {
          links.push({ target: attr.value, heading });
        }
      }
    }
  });
  return { ids, links };
}

/**
 * Every `/docs/...` link, `/docs/...#anchor` link and same-page `#anchor` link
 * under `dir` that points at no page or at no heading id. Each problem names
 * the page, the link and the heading the link sits under.
 */
export function checkDocsLinks(dir: string): string[] {
  const files = docsPageFiles(dir);
  const pages = new Map<string, Page>();
  const problems: string[] = [];
  const page = (path: string) => {
    const file = files.get(path);
    if (!file) return undefined;
    let found = pages.get(path);
    if (!found) {
      found = readPage(readFileSync(file, "utf8"));
      pages.set(path, found);
    }
    return found;
  };
  for (const [path, file] of files) {
    const here = page(path)!;
    for (const { target, heading } of here.links) {
      const isDocs = /^\/docs(?=[/#?]|$)/.test(target);
      if (!isDocs && !target.startsWith("#")) continue;
      const [withoutHash, anchor] = target.split("#");
      const to = withoutHash ? withoutHash.split("?")[0] : path;
      // `/docs/x.md` is the Markdown twin of `/docs/x`.
      const route = to.replace(/\.md$/, "").replace(/(?<=.)\/$/, "");
      const where = `${relative(dir, file)}: [${target}] under "${heading}"`;
      const there = page(route);
      if (!there) problems.push(`${where}: no page at ${route}`);
      else if (anchor && !there.ids.has(anchor))
        problems.push(`${where}: no heading with id "${anchor}" on ${route}`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const dir = fileURLToPath(new URL("../content/docs/", import.meta.url));
  const problems = checkDocsLinks(dir);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    throw new Error(`${problems.length} broken docs links.`);
  }
  console.log("Every docs link and anchor resolves.");
}
