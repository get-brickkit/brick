/*
 * How a docs page runs in the dashboard. The server compiles each MDX page to a
 * function body whose JSX calls `jsx`, `jsxs` and `Fragment` from its first
 * argument (`DocsPage.code`). The runtime here supplies those three, so running
 * the body gives a plain element tree, `{ type, props, children }`, which is
 * then drawn with Effect UI:
 *
 * - a tag name (`"p"`, `"table"`) becomes `h[tag]`, with `class`, a style
 *   object as CSS text, and every other attribute by name;
 * - a component (what MDX names, or an HTML tag the registry overrides) is
 *   called as `(h, props, children, docs)`, a `DocsComponent`.
 *
 * Nothing here is React, and nothing here knows a component by name: the
 * registry (`components/docs/docs-components.ts`, plus the project's own) maps
 * names to view functions, and MDX hands each element its function.
 */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import type { DocsHeading } from "../src/dashboard-protocol";

// ---------------------------------------------------------------------------
// The element tree

/** What a fragment (`<>...</>`) is in the tree. */
export const Fragment: unique symbol = Symbol.for("brick.docs.Fragment");

export type DocsType = string | typeof Fragment | AnyDocsComponent;

/** A string, or an element whose children are such values. */
export type DocsNodeValue = string | DocsElement;

export interface DocsElement {
  readonly type: DocsType;
  /** The attributes and props as written, without `children`. */
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: ReadonlyArray<DocsNodeValue>;
}

/** What a component knows about where it is drawn, beside its props and children. */
export interface DocsContext<M> {
  /** The address of the page being drawn, `["guide", "setup"]`. */
  readonly slugs: ReadonlyArray<string>;
  /** The headings of the page, as its table of contents lists them. */
  readonly headings: ReadonlyArray<DocsHeading>;
  /** Where this element sits in the page (`0.3.1`): unique, so usable as a child component's key. */
  readonly path: string;
  /** The children as written, before they were drawn; for a component that reads them (a tab's value). */
  readonly elements: ReadonlyArray<DocsNodeValue>;
  /** Draw one of `elements` again (a tab's panel into a slot). */
  readonly render: (element: DocsNodeValue) => View.Children<M>;
}

/**
 * A component a docs page can use: a view function. It is `h`, its props as
 * written in the page, its children already drawn, and `docs` for what the
 * page knows. It returns a builder (or anything a view may return). Write it
 * generic in the message type and it fits every page:
 *
 * ```ts
 * import type { DocsComponent } from "@brickkit/cli/dashboard";
 *
 * export const Note: DocsComponent<{ title?: string }> = (h, props, children) =>
 *   h.aside.class("rounded-md border p-3").children(
 *     props.title ? h.strong(props.title) : null,
 *     children,
 *   );
 * ```
 *
 * A component has no state or events of its own: it is drawn with the page's
 * `h`. For state, place a component of your own from inside it, with a `key`
 * (`docs.path` is unique per page position).
 */
export type DocsComponent<P extends object = Record<string, unknown>> = <M>(
  h: Html.H<M>,
  props: P,
  children: View.Children<M>,
  docs: DocsContext<M>,
) => View.Input<M, any>;

// A registry holds components of different props.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyDocsComponent = DocsComponent<any>;

/** Components by the name a page uses: `Callout`, or an HTML tag to replace (`h2`). */
export type DocsComponents = Readonly<Record<string, AnyDocsComponent>>;

/**
 * The components a project's module exports: each function it exports by
 * name, then those of an exported `components` object (or the default
 * export), which win. Anything that is not a function is ignored.
 */
export function componentsOf(module: unknown): DocsComponents {
  if (typeof module !== "object" || module === null) return {};
  const exported = module as Record<string, unknown>;
  const functions = (source: unknown): [string, AnyDocsComponent][] =>
    typeof source === "object" && source !== null
      ? Object.entries(source).filter(
          (entry): entry is [string, AnyDocsComponent] =>
            typeof entry[1] === "function",
        )
      : [];
  const named = functions(exported).filter(
    ([name]) => name !== "default" && name !== "components",
  );
  const object = functions(exported.components ?? exported.default);
  return Object.fromEntries([...named, ...object]);
}

// ---------------------------------------------------------------------------
// The JSX runtime

const childrenOf = (
  value: unknown,
  out: DocsNodeValue[] = [],
): DocsNodeValue[] => {
  if (Array.isArray(value)) for (const item of value) childrenOf(item, out);
  else if (typeof value === "string") out.push(value);
  else if (typeof value === "number" || typeof value === "bigint")
    out.push(String(value));
  else if (isElement(value)) out.push(value);
  // null, undefined and booleans draw nothing, as in JSX.
  return out;
};

/** `jsx` and `jsxs` of the automatic JSX runtime. */
export const jsx = (
  type: DocsType,
  props: Record<string, unknown> | null,
): DocsElement => {
  const { children, key: _key, ...rest } = props ?? {};
  return { type, props: rest, children: childrenOf(children) };
};
export const jsxs = jsx;

export const isElement = (value: unknown): value is DocsElement =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  "props" in value &&
  "children" in value;

interface MdxModule {
  readonly default: (props: { components: DocsComponents }) => unknown;
}

/**
 * Run a compiled page against `components` and return its element tree.
 * MDX throws when the page uses a component nobody provided
 * (`Expected component `X` to be defined`); `runMdxProblem` reads that.
 */
export function runMdx(code: string, components: DocsComponents): DocsElement {
  const run = new Function(code) as (runtime: unknown) => MdxModule;
  const tree = run({ Fragment, jsx, jsxs }).default({ components });
  return isElement(tree)
    ? tree
    : { type: Fragment, props: {}, children: childrenOf(tree) };
}

/** A page that failed to run, as a title and a hint a reader can act on. */
export function runMdxProblem(error: unknown): { title: string; hint: string } {
  const message = error instanceof Error ? error.message : String(error);
  // MDX throws this when a page uses a component nobody provided.
  const missing = /Expected component `([^`]+)` to be defined/.exec(message);
  return missing
    ? {
        title: `<${missing[1]}> is not defined`,
        hint: `Export ${missing[1]} from the file named in documentation.components, or import it in the page.`,
      }
    : { title: "This page failed to render", hint: message };
}

// ---------------------------------------------------------------------------
// Attributes

const kebab = (name: string) =>
  name.startsWith("--")
    ? name
    : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

// Where a number is not a length. shortcut: React's full list has more (grid lines, line-clamp), add one when a page needs it.
const UNITLESS =
  /^(opacity|z-index|line-height|flex|flex-grow|flex-shrink|font-weight|order|zoom|scale|aspect-ratio|columns|column-count|orphans|widows|tab-size)$/;

const cssValue = (name: string, value: unknown): string =>
  typeof value === "number" &&
  value !== 0 &&
  !name.startsWith("--") &&
  !UNITLESS.test(name)
    ? `${value}px`
    : String(value);

/** A style object as CSS text. `--shiki-light` and `background-color` stay as written; camelCase is converted; a number is px, as in React. */
export const cssText = (style: Readonly<Record<string, unknown>>): string =>
  Object.entries(style)
    .filter(
      ([, value]) =>
        value !== null &&
        value !== undefined &&
        value !== false &&
        value !== "",
    )
    .map(([name, value]) => `${kebab(name)}:${cssValue(kebab(name), value)}`)
    .join(";");

const ATTRIBUTE_NAMES: Readonly<Record<string, string>> = {
  className: "class",
  htmlFor: "for",
  tabIndex: "tabindex",
};

/**
 * The attributes of an element's props as HTML has them: `className` is
 * `class`, a style object is CSS text, `true` is an empty attribute, and
 * anything that is not text (handlers, objects, `false`) is left out.
 */
export function attributesOf(
  props: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(props)) {
    if (
      name === "children" ||
      name === "ref" ||
      name === "dangerouslySetInnerHTML"
    )
      continue;
    const attribute = ATTRIBUTE_NAMES[name] ?? name;
    if (value === true) out[attribute] = "";
    else if (typeof value === "string" || typeof value === "number")
      out[attribute] = String(value);
    else if (
      attribute === "style" &&
      typeof value === "object" &&
      value !== null
    ) {
      const css = cssText(value as Record<string, unknown>);
      if (css) out.style = css;
    }
  }
  return out;
}

/** The text of a node and everything under it, for a label or a copy button. */
export function textOf(
  node: DocsNodeValue | ReadonlyArray<DocsNodeValue>,
): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node as DocsElement).children.map(textOf).join("");
}

// ---------------------------------------------------------------------------
// Tabs

export interface TabGroup {
  readonly labels: string[];
  /** The panel of each label (a `<Tab>`), when the page wrote one. */
  readonly panels: (DocsElement | undefined)[];
  /** The label shown first. */
  readonly initial: number;
}

const escapeValue = (label: string) => label.toLowerCase().replace(/\s+/g, "-");

/**
 * The tabs of a `<Tabs items={[...]}>` or of the code tabs the `npm` fence
 * and `tab="..."` fences make (`CodeBlockTabs`: a list of triggers, then a
 * panel for each). Read from the elements as written, whatever the
 * components are named, so a project that replaces `Tab` still works.
 */
export function tabsOf(
  props: Readonly<Record<string, unknown>>,
  elements: ReadonlyArray<DocsNodeValue>,
): TabGroup {
  const elementsOnly = elements.filter(isElement);
  const valueOf = (element: DocsElement) =>
    typeof element.props.value === "string" ? element.props.value : undefined;
  const list = elementsOnly.find((element) => valueOf(element) === undefined);
  const panelsByValue = elementsOnly.filter(
    (element) => valueOf(element) !== undefined,
  );
  const items = Array.isArray(props.items)
    ? props.items.map((item) =>
        typeof item === "string" ? item : String(item),
      )
    : undefined;

  if (items) {
    const panels = items.map(
      (label, index) =>
        panelsByValue.find(
          (element) =>
            valueOf(element) === label ||
            valueOf(element) === escapeValue(label),
        ) ?? elementsOnly[index],
    );
    const named =
      typeof props.defaultValue === "string"
        ? items.indexOf(props.defaultValue)
        : -1;
    const initial =
      typeof props.defaultIndex === "number"
        ? Math.max(
            Math.min(Math.floor(props.defaultIndex), items.length - 1),
            0,
          )
        : Math.max(named, 0);
    return { labels: items, panels, initial };
  }
  const triggers = (list?.children ?? [])
    .filter(isElement)
    .filter((element) => valueOf(element) !== undefined);
  if (triggers.length > 0) {
    const labels = triggers.map(
      (trigger) => textOf(trigger) || valueOf(trigger)!,
    );
    const panels = triggers.map((trigger) =>
      panelsByValue.find((element) => valueOf(element) === valueOf(trigger)),
    );
    const named =
      typeof props.defaultValue === "string"
        ? triggers.findIndex(
            (trigger) => valueOf(trigger) === props.defaultValue,
          )
        : -1;
    return { labels, panels, initial: Math.max(named, 0) };
  }
  return {
    labels: panelsByValue.map((element) => valueOf(element)!),
    panels: panelsByValue,
    initial: 0,
  };
}

// ---------------------------------------------------------------------------
// Drawing

/** Elements whose children are never text, so the newlines MDX puts between them are dropped. */
const BLOCK_PARENTS = new Set([
  "ul",
  "ol",
  "dl",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "#component",
  "#fragment",
]);
const WHITESPACE_BETWEEN = /^\s*\n\s*$/;

export interface PageOptions {
  readonly slugs: ReadonlyArray<string>;
  readonly headings: ReadonlyArray<DocsHeading>;
}

type AnyH = Html.H<any>;
type Leaf = View.Content<any, any> | string | false | null | undefined;
type Drawn = Leaf | ReadonlyArray<Leaf>;

/** Children are one flat list: a fragment or a component may return several. */
const spread = (value: Drawn | ReadonlyArray<Drawn>, out: Leaf[]): Leaf[] => {
  if (Array.isArray(value))
    for (const item of value) spread(item as Drawn, out);
  else out.push(value as Leaf);
  return out;
};

/** A root builder for a tag: `h.div`, or `h.el(tag)` for one `h` has no builder for. */
const builderFor = (h: AnyH, tag: string): any => {
  const root = (h as unknown as Record<string, unknown>)[tag];
  const known =
    typeof root === "object" || typeof root === "function"
      ? (root as { attrs?: unknown } | null)
      : null;
  return known && typeof known.attrs === "function" ? known : h.el(tag);
};

const problem = (h: AnyH, title: string, hint: string, path: string): Drawn =>
  h.div
    .key(path)
    .class(
      "my-4 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm",
    )
    .children(
      h.div.class("font-medium text-destructive").children(title),
      h.div
        .class("mt-1 whitespace-pre-wrap text-muted-foreground")
        .children(hint),
    );

function drawChildren(
  h: AnyH,
  children: ReadonlyArray<DocsNodeValue>,
  path: string,
  parent: string,
  page: PageOptions,
): Leaf[] {
  const out: Leaf[] = [];
  const blockOnly = BLOCK_PARENTS.has(parent);
  children.forEach((child, index) => {
    if (
      typeof child === "string" &&
      blockOnly &&
      WHITESPACE_BETWEEN.test(child)
    )
      return;
    spread(draw(h, child, `${path}.${index}`, page), out);
  });
  return out;
}

/** Draw one node; `path` is its position in the page, which keys the element. */
export function draw(
  h: AnyH,
  node: DocsNodeValue,
  path: string,
  page: PageOptions,
): Drawn {
  if (typeof node === "string") return node;
  const { type } = node;
  if (type === Fragment)
    return drawChildren(h, node.children, path, "#fragment", page);
  if (typeof type === "string") {
    let builder = builderFor(h, type).attrs(attributesOf(node.props));
    if (typeof builder.children === "function" && node.children.length > 0)
      builder = builder.children(
        drawChildren(h, node.children, path, type, page),
      );
    return builder.key(path);
  }
  const children = drawChildren(h, node.children, path, "#component", page);
  const docs: DocsContext<any> = {
    slugs: page.slugs,
    headings: page.headings,
    path,
    elements: node.children,
    render: (element) =>
      spread(
        draw(h, element, `${path}.${node.children.indexOf(element)}`, page),
        [],
      ),
  };
  try {
    return type(h, node.props, children as never, docs);
  } catch (error) {
    // One component's failure should not blank the page.
    return problem(
      h,
      "A component failed to render",
      error instanceof Error ? error.message : String(error),
      path,
    );
  }
}

/**
 * Run and draw a page. A page that does not run (a missing component, a
 * mistake in the MDX) is drawn as the problem, so the rest of the dashboard
 * keeps working.
 */
export function drawPage(
  h: AnyH,
  code: string,
  components: DocsComponents,
  page: PageOptions,
): Drawn {
  let tree: DocsElement;
  try {
    tree = runMdx(code, components);
  } catch (error) {
    const { title, hint } = runMdxProblem(error);
    return problem(h, title, hint, "page");
  }
  return draw(h, tree, "p", page);
}
