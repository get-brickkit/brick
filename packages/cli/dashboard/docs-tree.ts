/*
 * The docs sidebar's tree, as plain functions: which folder holds the open
 * page, and which page opens first when the docs have no index of their own.
 */
import type { DocsNode } from "./schema";

export type TreeNode = typeof DocsNode.Type;

/** A tree route (`/guide/setup`) as the segments the dashboard's route uses. */
export const segmentsOf = (url: string): string[] =>
  url.split("/").filter(Boolean);

export const sameSegments = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean =>
  a.length === b.length && a.every((segment, index) => segment === b[index]);

/** Whether `node` is the page at `current`, or a folder with it somewhere inside. */
export const holds = (
  node: TreeNode,
  current: ReadonlyArray<string>,
): boolean =>
  node.type === "page"
    ? sameSegments(segmentsOf(node.url), current)
    : node.type === "folder"
      ? (node.index
          ? sameSegments(segmentsOf(node.index.url), current)
          : false) || node.children.some((child) => holds(child, current))
      : false;

/** The first page in reading order, for opening the docs when there is no index. */
export function firstPage(
  nodes: ReadonlyArray<TreeNode>,
): string[] | undefined {
  for (const node of nodes) {
    if (node.type === "page") return segmentsOf(node.url);
    if (node.type === "folder") {
      if (node.index) return segmentsOf(node.index.url);
      const inside = firstPage(node.children);
      if (inside) return inside;
    }
  }
  return undefined;
}

/** Where a search hit points: its page's segments and the heading inside it. */
export function hitTarget(url: string): {
  slugs: string[];
  anchor: string | undefined;
} {
  const at = url.indexOf("#");
  const path = at < 0 ? url : url.slice(0, at);
  const anchor = at < 0 ? undefined : url.slice(at + 1);
  return { slugs: segmentsOf(path), anchor: anchor || undefined };
}
