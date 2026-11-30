/*
 * Addresses inside the docs. The dashboard's address is the URL fragment
 * (`#/docs/guide/setup`), and its router reads everything after a second `#`
 * as the page's own anchor and drops it. So a heading's anchor travels as the
 * last character run of the route's last segment: `#/docs/guide/setup%23install`
 * is the page `guide/setup`, scrolled to `install`. `splitAnchor` reads that
 * back, `docsHref` writes it.
 */
import { decode } from "../src/dashboard-protocol";
import { AppRoute } from "./routes";

/** The page's slugs and the anchor the route's segments carry (`["guide", "setup#install"]`). */
export function splitAnchor(path: ReadonlyArray<string>): {
  slugs: string[];
  anchor: string | undefined;
} {
  const last = path.at(-1);
  const at = last === undefined ? -1 : last.indexOf("#");
  if (last === undefined || at < 0)
    return { slugs: [...path], anchor: undefined };
  const slugs = [...path.slice(0, -1), last.slice(0, at)].filter(Boolean);
  const anchor = last.slice(at + 1);
  return { slugs, anchor: anchor || undefined };
}

/** The dashboard address of a docs page, at one of its headings when `anchor` is given. Call it in a view, once the router is mounted. */
export function docsHref(
  slugs: ReadonlyArray<string>,
  anchor?: string,
): string {
  if (anchor)
    return AppRoute.DocsPath.href({
      params: { "*": `${slugs.join("/")}#${anchor}` },
    });
  return slugs.length === 0
    ? AppRoute.Docs.href()
    : AppRoute.DocsPath.href({ params: { "*": slugs.join("/") } });
}

/**
 * The address a link in a page should have. The server already turned links
 * to other pages into dashboard routes (`#/docs/guide/setup#install`); this
 * writes their anchor the way the router keeps it, and turns a link to a
 * heading of this very page (`#install`) into this page's route. Anything else
 * (another site, a route of another view) is left as it is.
 */
export function docsLinkHref(
  href: string,
  slugs: ReadonlyArray<string>,
): string {
  if (href.startsWith("#/docs") && /^#\/docs(\/|#|$)/.test(href)) {
    const at = href.indexOf("#", 1);
    const route = at < 0 ? href : href.slice(0, at);
    const anchor = at < 0 ? undefined : decode(href.slice(at + 1));
    const target = route
      .slice("#/docs".length)
      .split("/")
      .filter(Boolean)
      .map(decode);
    return docsHref(target, anchor);
  }
  if (href.startsWith("#") && !href.startsWith("#/"))
    return docsHref(slugs, decode(href.slice(1)));
  return href;
}

/** Whether a link leaves the dashboard (another site, mail), so it opens in a tab of its own. */
export const isOutsideLink = (href: string): boolean =>
  /^(https?:)?\/\//i.test(href);
