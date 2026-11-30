import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Query } from "@effect/ui";
import { HtmlServer } from "@effect/ui/html";
import { Effect, Layer, Option, Schema } from "effect";
import {
  ApiError,
  DashboardApi,
  DocsPageResponse,
  type DashboardApiShape,
} from "../dashboard/api";
import { DocsContent } from "../dashboard/components/docs/DocsContent";
import { activeHeading } from "../dashboard/components/docs/DocsToc";
import { builtinComponents } from "../dashboard/components/docs/docs-components";
import {
  docsHref,
  docsLinkHref,
  isOutsideLink,
  splitAnchor,
} from "../dashboard/docs-link";
import {
  Fragment,
  attributesOf,
  componentsOf,
  cssText,
  jsx,
  runMdx,
  runMdxProblem,
  tabsOf,
  textOf,
  type DocsComponent,
  type DocsElement,
} from "../dashboard/docs-runtime";
import {
  firstPage,
  hitTarget,
  holds,
  segmentsOf,
  type TreeNode,
} from "../dashboard/docs-tree";
import { GetDocsPage } from "../dashboard/queries/DocsPage";
import { SearchDocs } from "../dashboard/queries/DocsSearch";
import { AppRoute } from "../dashboard/routes";
import { DocsInfoCodec, DocsSearchHitCodec } from "../dashboard/schema";
import { openDocs } from "../src/dev-docs";

const fakeApi = (answers: Partial<DashboardApiShape>) =>
  Layer.succeed(
    DashboardApi,
    new Proxy(answers as DashboardApiShape, {
      get: (target, name) =>
        name in target
          ? target[name as keyof DashboardApiShape]
          : Effect.die(`The test did not expect DashboardApi.${String(name)}`),
    }),
  );

const element = (
  type: DocsElement["type"],
  props: Record<string, unknown> = {},
  ...children: DocsElement["children"][number][]
): DocsElement => ({ type, props, children });

// A page as the compiler writes it: the JSX runtime comes in as the argument.
const PAGE = `
const {Fragment: _Fragment, jsx: _jsx, jsxs: _jsxs} = arguments[0];
function _createMdxContent(props) {
  const _components = { p: "p", strong: "strong", ...props.components }, {Note} = _components;
  if (!Note) _missingMdxReference("Note", true);
  return _jsxs(_Fragment, { children: [
    _jsx(_components.p, { class: "lead", style: { "--x": "1", "background-color": "red" }, children: ["Hi ", _jsx(_components.strong, { children: "there" })] }),
    "\\n",
    _jsx(Note, { title: "Hey", children: "inside" }),
  ] });
}
function MDXContent(props = {}) { return _createMdxContent(props); }
return { default: MDXContent };
function _missingMdxReference(id, component) {
  throw new Error("Expected " + (component ? "component" : "object") + " \`" + id + "\` to be defined: you likely forgot to import, pass, or provide it.");
}
`;

const Note: DocsComponent<{ title?: string }> = (h, props, children) =>
  h.aside
    .class("note")
    .children(props.title ? h.b(props.title) : null, children);

describe("the element-tree runtime", () => {
  it("builds elements from jsx calls, flattening children and dropping holes", () => {
    const tree = jsx("div", {
      id: "a",
      children: ["x", [null, 2, false, jsx("i", { children: "y" })], undefined],
    });
    expect(tree).toEqual({
      type: "div",
      props: { id: "a" },
      children: ["x", "2", { type: "i", props: {}, children: ["y"] }],
    });
    expect(jsx(Fragment, null).children).toEqual([]);
  });

  it("runs a compiled page against the components it is given", () => {
    const tree = runMdx(PAGE, { Note });
    expect(tree.type).toBe(Fragment);
    const [paragraph, newline, note] = tree.children as DocsElement[];
    expect(paragraph).toMatchObject({ type: "p", props: { class: "lead" } });
    expect(newline).toBe("\n");
    // MDX hands the element the very function it was given.
    expect(note).toMatchObject({
      type: Note,
      props: { title: "Hey" },
      children: ["inside"],
    });
  });

  it("says which component is missing, in words a docs author can act on", () => {
    let error: unknown;
    try {
      runMdx(PAGE, {});
    } catch (caught) {
      error = caught;
    }
    expect(runMdxProblem(error)).toEqual({
      title: "<Note> is not defined",
      hint: "Export Note from the file named in documentation.components, or import it in the page.",
    });
    expect(runMdxProblem(new Error("boom")).title).toBe(
      "This page failed to render",
    );
  });
});

describe("attributes", () => {
  it("writes HTML's names, CSS text for a style, and drops what is not text", () => {
    expect(
      attributesOf({
        className: "a b",
        htmlFor: "x",
        tabIndex: 0,
        disabled: true,
        hidden: false,
        onClick: () => {},
        data: { no: 1 },
        children: "ignored",
        style: {
          "--shiki-light": "#fff",
          backgroundColor: "red",
          margin: "",
          color: null,
        },
      }),
    ).toEqual({
      class: "a b",
      for: "x",
      tabindex: "0",
      disabled: "",
      style: "--shiki-light:#fff;background-color:red",
    });
  });

  it("gives a number a px length, as React does, except where a number is the unit", () => {
    expect(
      cssText({
        marginTop: 8,
        padding: 0,
        opacity: 0.5,
        zIndex: 3,
        lineHeight: 1.5,
        flex: 1,
        fontWeight: 600,
        "--gap": 8,
      }),
    ).toBe(
      "margin-top:8px;padding:0;opacity:0.5;z-index:3;line-height:1.5;flex:1;font-weight:600;--gap:8",
    );
  });

  it("makes CSS text and plain text", () => {
    expect(cssText({ "--a": 1, fontSize: "2px" })).toBe("--a:1;font-size:2px");
    const tree = element(
      "p",
      {},
      "a ",
      element("b", {}, "b"),
      element(Fragment, {}, "c"),
    );
    expect(textOf(tree)).toBe("a bc");
  });
});

describe("components a project exports", () => {
  it("takes functions by name and from `components`, which wins", () => {
    const first = () => null;
    const second = () => null;
    const third = () => null;
    expect(
      Object.keys(
        componentsOf({
          Note: first,
          Both: first,
          components: { Both: second, Extra: third },
          version: 3,
        }),
      ).sort(),
    ).toEqual(["Both", "Extra", "Note"]);
    expect(
      componentsOf({ Both: first, components: { Both: second } }).Both,
    ).toBe(second);
    expect(componentsOf({ default: { A: first } }).A).toBe(first);
    expect(componentsOf(undefined)).toEqual({});
  });
});

describe("tabs", () => {
  const tab = (value: string, text: string) => element("Tab", { value }, text);

  it("reads `<Tabs items>` by value, then by position", () => {
    const group = tabsOf(
      { items: ["Alpha one", "Beta"], defaultValue: "Beta" },
      [tab("alpha-one", "A"), tab("Beta", "B"), "\n"],
    );
    expect(group.labels).toEqual(["Alpha one", "Beta"]);
    expect(group.panels.map((panel) => textOf(panel!))).toEqual(["A", "B"]);
    expect(group.initial).toBe(1);
    expect(
      tabsOf({ items: ["x", "y"] }, [
        element("Tab", {}, "1"),
        element("Tab", {}, "2"),
      ]).panels,
    ).toHaveLength(2);
  });

  it("keeps defaultIndex on a tab that exists", () => {
    const panels = [tab("a", "A"), tab("b", "B"), tab("c", "C")];
    const items = ["a", "b", "c"];
    expect(tabsOf({ items, defaultIndex: 5 }, panels).initial).toBe(2);
    expect(tabsOf({ items, defaultIndex: -1 }, panels).initial).toBe(0);
    expect(tabsOf({ items, defaultIndex: 1.5 }, panels).initial).toBe(1);
  });

  it("reads the code tabs a fence compiles to", () => {
    const list = element(
      "List",
      {},
      element("Trigger", { value: "npm" }, "npm"),
      element("Trigger", { value: "pnpm" }, "pnpm"),
    );
    const group = tabsOf({ defaultValue: "pnpm" }, [
      list,
      tab("npm", "install a"),
      tab("pnpm", "add a"),
    ]);
    expect(group.labels).toEqual(["npm", "pnpm"]);
    expect(group.panels.map((panel) => textOf(panel!))).toEqual([
      "install a",
      "add a",
    ]);
    expect(group.initial).toBe(1);
  });
});

describe("links", () => {
  AppRoute.setBase("#");

  it("keeps a heading's anchor as the end of the route's last segment", () => {
    expect(docsHref(["guide", "setup"])).toBe("#/docs/guide/setup");
    expect(docsHref(["guide", "setup"], "install")).toBe(
      "#/docs/guide/setup%23install",
    );
    expect(docsHref([], "top")).toBe("#/docs/%23top");
    expect(docsHref([])).toBe("#/docs");
  });

  it("reads it back from what the router hands over", () => {
    const parsed = Option.getOrThrow(
      AppRoute.parse("#/docs/guide/setup%23my%20head"),
    );
    expect(parsed).toMatchObject({
      _tag: "DocsPath",
      params: { "*": "guide/setup#my head" },
    });
    expect(splitAnchor(["guide", "setup#my head"])).toEqual({
      slugs: ["guide", "setup"],
      anchor: "my head",
    });
    expect(splitAnchor(["#top"])).toEqual({ slugs: [], anchor: "top" });
    expect(splitAnchor(["guide", "setup"])).toEqual({
      slugs: ["guide", "setup"],
      anchor: undefined,
    });
    expect(splitAnchor([])).toEqual({ slugs: [], anchor: undefined });
  });

  it("rewrites the server's page links and a page's own anchors, and leaves the rest", () => {
    const here = ["guide", "setup"];
    expect(docsLinkHref("#/docs/guide/deploy#ship", here)).toBe(
      "#/docs/guide/deploy%23ship",
    );
    expect(docsLinkHref("#/docs/guide/deploy", here)).toBe(
      "#/docs/guide/deploy",
    );
    expect(docsLinkHref("#/docs", here)).toBe("#/docs");
    expect(docsLinkHref("#config-file", here)).toBe(
      "#/docs/guide/setup%23config-file",
    );
    expect(docsLinkHref("#/requests", here)).toBe("#/requests");
    expect(docsLinkHref("https://example.com", here)).toBe(
      "https://example.com",
    );
    expect(docsLinkHref("../assets/spec.pdf", here)).toBe("../assets/spec.pdf");
    expect(isOutsideLink("https://example.com")).toBe(true);
    expect(isOutsideLink("#/docs")).toBe(false);
  });
});

describe("the sidebar's tree", () => {
  const tree: TreeNode[] = [
    { type: "separator", name: "Guides" },
    {
      type: "folder",
      name: "Guide",
      children: [
        { type: "page", name: "Setup", url: "/guide/setup" },
        { type: "page", name: "Deploy", url: "/guide/deploy" },
      ],
    },
    { type: "page", name: "Other", url: "/other" },
  ];

  it("finds the first page, through folders without an index", () => {
    expect(firstPage(tree)).toEqual(["guide", "setup"]);
    expect(
      firstPage([
        {
          type: "folder",
          name: "G",
          index: { name: "G", url: "/g" },
          children: [],
        },
      ]),
    ).toEqual(["g"]);
    expect(firstPage([{ type: "separator" }])).toBeUndefined();
  });

  it("knows which folder holds the open page", () => {
    expect(holds(tree[1]!, ["guide", "deploy"])).toBe(true);
    expect(holds(tree[1]!, ["other"])).toBe(false);
    expect(holds(tree[2]!, ["other"])).toBe(true);
    expect(segmentsOf("/guide/setup/")).toEqual(["guide", "setup"]);
  });

  it("reads where a search hit points", () => {
    expect(hitTarget("/guide/setup#install")).toEqual({
      slugs: ["guide", "setup"],
      anchor: "install",
    });
    expect(hitTarget("/")).toEqual({ slugs: [], anchor: undefined });
  });
});

describe("the table of contents", () => {
  it("marks the last heading above the reading line, or the first", () => {
    const tops: Record<string, number> = { a: -300, b: 40, c: 400 };
    expect(activeHeading(["a", "b", "c"], (id) => tops[id])).toBe("b");
    expect(activeHeading(["a", "b"], () => 500)).toBe("a");
    expect(activeHeading(["a", "b"], () => undefined)).toBe("a");
    expect(activeHeading([], () => 0)).toBeNull();
  });
});

describe("what the server answers", () => {
  it("decodes a page, with or without code or an error", () => {
    const base = {
      title: "Setup",
      path: "guide/setup.mdx",
      slugs: ["guide", "setup"],
      toc: [{ title: "Install", url: "#install", depth: 2 }],
    };
    expect(
      Schema.decodeUnknownSync(DocsPageResponse)({ ...base, code: "return {}" })
        .code,
    ).toBe("return {}");
    expect(
      Schema.decodeUnknownSync(DocsPageResponse)({
        ...base,
        code: "",
        error: "bad",
      }).error,
    ).toBe("bad");
    expect(() =>
      Schema.decodeUnknownSync(DocsPageResponse)({
        ...base,
        toc: [{ title: 1 }],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(DocsPageResponse)({ title: "x" }),
    ).toThrow();
  });

  it("decodes the tree and the search hits", () => {
    const info = Schema.decodeUnknownSync(DocsInfoCodec)({
      revision: 3,
      components: false,
      tree: {
        name: "Docs",
        children: [
          { type: "page", name: "Home", url: "/" },
          {
            type: "folder",
            name: "Guide",
            children: [{ type: "page", name: "Setup", url: "/guide/setup" }],
            defaultOpen: true,
          },
          { type: "separator" },
        ],
      },
    });
    expect(info.tree.children).toHaveLength(3);
    expect(() =>
      Schema.decodeUnknownSync(DocsInfoCodec)({ revision: "3" }),
    ).toThrow();
    expect(
      Schema.decodeUnknownSync(Schema.Array(DocsSearchHitCodec))([
        { id: "a", type: "heading", content: "Install", url: "/x#install" },
      ]),
    ).toHaveLength(1);
    expect(() =>
      Schema.decodeUnknownSync(Schema.Array(DocsSearchHitCodec))([
        { id: "a", type: "other", content: "", url: "" },
      ]),
    ).toThrow();
  });
});

describe("the docs queries", () => {
  const read = <A, E>(
    layer:
      | Layer.Layer<never, never, DashboardApi>
      | Layer.Layer<any, never, any>,
    effect: Effect.Effect<A, E, any>,
  ) =>
    effect.pipe(
      Effect.provide(Layer.mergeAll(layer, Query.layer()) as never),
      Effect.runPromise,
    );

  it("asks the api for a page by its slugs, and keeps its 404 for the view", async () => {
    const asked: string[][] = [];
    const api = fakeApi({
      docsPage: (slugs) => {
        asked.push([...slugs]);
        return slugs[0] === "gone"
          ? Effect.fail(
              new ApiError({
                url: "/api/docs/page/gone",
                status: 404,
                message: "Not Found",
              }),
            )
          : Effect.succeed({
              title: "T",
              path: "t.mdx",
              slugs: [...slugs],
              toc: [],
              code: "",
            });
      },
    });
    const layer = GetDocsPage.layer.pipe(Layer.provide(api));
    const page = await read(
      layer,
      GetDocsPage.get({ slugs: ["a", "b"], revision: 1 }),
    );
    expect(page.slugs).toEqual(["a", "b"]);
    const error = await read(
      layer,
      GetDocsPage.get({ slugs: ["gone"], revision: 1 }).pipe(Effect.flip),
    );
    expect(error.status).toBe(404);
    expect(asked).toEqual([["a", "b"], ["gone"]]);
  });

  it("asks the api for the hits of a query", async () => {
    const api = fakeApi({
      docsSearch: (query) =>
        Effect.succeed([
          { id: query, type: "page" as const, content: query, url: "/x" },
        ]),
    });
    const hits = await read(
      SearchDocs.layer.pipe(Layer.provide(api)),
      SearchDocs.get({ query: "inst", revision: 1 }),
    );
    expect(hits.map((hit) => hit.id)).toEqual(["inst"]);
  });
});

describe("a page drawn by Effect UI", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0))
      await rm(root, { recursive: true, force: true });
  });

  /** The real compiler's output for `files`, drawn the way the dashboard draws it. */
  async function draw(
    page: string,
    extra: Record<string, string> = {},
    components = {},
  ) {
    const root = await mkdtemp(join(tmpdir(), "brick-docs-draw-"));
    roots.push(root);
    const files: Record<string, string> = {
      "docs/index.mdx": "---\ntitle: Home\n---\n\nhello\n",
      "docs/guide/deploy.md": "# Deploy\n\n## Ship\n",
      "docs/page.mdx": page,
      ...extra,
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const opened = await openDocs({
      base: root,
      documentation: { dir: "./docs" },
      warn: () => {},
    });
    if (opened.status !== "ready") throw new Error(JSON.stringify(opened));
    try {
      const compiled = (await opened.docs.page(["page"]))!;
      expect(compiled.error).toBeUndefined();
      const { html } = await Effect.runPromise(
        HtmlServer.renderToHtml(DocsContent, {
          path: compiled.path,
          slugs: compiled.slugs,
          code: compiled.code,
          headings: compiled.toc,
          components,
          anchor: null,
        }),
      );
      return html;
    } finally {
      opened.docs.close();
    }
  }

  it("draws text, links to other pages, headings with anchors, and highlighted code", async () => {
    AppRoute.setBase("#");
    const html = await draw(
      '## Install\n\nRead [deploy](./guide/deploy.md#ship), [this](#install) and [out](https://example.com).\n\n```ts title="a.ts"\nconst a = 1;\n```\n',
    );
    expect(html).toContain('<h2 class="scroll-mt-20');
    expect(html).toContain('id="install"');
    expect(html).toContain('href="#/docs/page%23install"');
    expect(html).toContain('href="#/docs/guide/deploy%23ship"');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain("--shiki-light");
    expect(html).toContain("a.ts");
    expect(html).toContain("Copy code");
  });

  it("draws tabs, callouts and a project's own component", async () => {
    const html = await draw(
      '<Callout type="warn" title="Careful">Mind it.</Callout>\n\n<Tabs items={["One", "Two"]}>\n<Tab value="One">first</Tab>\n<Tab value="Two">second</Tab>\n</Tabs>\n\n<Note title="Mine">custom</Note>\n',
      {},
      { Note },
    );
    expect(html).toContain("Careful");
    // UI SDK's tabs: the list, a tab per label, and a panel per tab.
    expect(html).toContain("<ui-tabs-list");
    expect(html.match(/<ui-tabs-tab /g)?.length).toBe(2);
    expect(html.match(/<ui-tabs-panel /g)?.length).toBe(2);
    expect(html).toContain("first");
    // Only the active tab's content is drawn.
    expect(html).not.toContain("second");
    expect(html).toContain('class="note"');
    expect(html).toContain("custom");
  });

  it("shows a panel when defaultIndex is past the last tab", async () => {
    const html = await draw(
      '<Tabs items={["One", "Two"]} defaultIndex={5}>\n<Tab value="One">first</Tab>\n<Tab value="Two">second</Tab>\n</Tabs>\n',
    );
    expect(html).toContain("second");
  });

  it("draws a Folder closed unless it says defaultOpen, as Fumadocs does", async () => {
    const folder = (props: string) =>
      draw(
        `<Files>\n<Folder name="src"${props}>\n<File name="a.ts" />\n</Folder>\n</Files>\n`,
      );
    expect(await folder("")).not.toMatch(/<details[^>]* open/);
    expect(await folder(' defaultOpen="false"')).not.toMatch(
      /<details[^>]* open/,
    );
    expect(await folder(" defaultOpen")).toMatch(/<details[^>]* open/);
  });

  it("says which component is missing instead of failing the page", async () => {
    const html = await draw("<Nope />\n");
    expect(html).toContain("&lt;Nope&gt; is not defined");
  });

  it("lets a project's component replace one of the dashboard's", async () => {
    const Shout: DocsComponent = (h, _props, children) =>
      h.p.class("shout").children(children);
    const html = await draw("hello\n", {}, { p: Shout });
    expect(html).toContain('<p class="shout"');
    expect(Object.keys(builtinComponents)).toContain("Callout");
  });
});
