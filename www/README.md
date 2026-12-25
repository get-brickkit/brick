# brick-ts www

Docs site for brick-ts, built with TanStack Start + Fumadocs.

Run development server:

```bash
bun install
bun run dev
```

Build and preview:

```bash
bun run build
bun run start
```

Content lives in `content/docs` (fumadocs-mdx).

## Docs tabs

Each tab is a root folder under `content/docs` with its own `meta.json`:
`(docs)` (the Docs tab, served at `/docs/<page>`), `cli`, `dashboard`, `client`,
`plugins`, `guides` and `reference`. The docs route uses the Fumadocs notebook
layout with `tabMode="navbar"`, which shows each root folder as a tab in the
navbar. A root folder's `meta.json` sets the tab's title, description and icon.
A `---Group---` entry in `meta.json` starts a sidebar group. `content/TEMPLATES.md` has a template for each kind of page.

A page with `draft: true` in its frontmatter is planned and has no content yet.
It has no route and is left out of the sidebar, search, the sitemap, `llms.txt`
and the prerender. Remove the line when the page is written.

When you move or delete a page, add its old URL to `src/lib/redirects.ts`.
`test/redirects.test.ts` checks that every page the docs had before the 0.17
rewrite still resolves, and that a URL that is a live page has no redirect.

## Check the snippets

A page with `snippets: checked` in its frontmatter has its `ts` and `tsx` code
blocks typechecked by `bun run docs:check` (`scripts/check-doc-snippets.ts`).
Build the packages first: the blocks are checked inside `www`, so
`@brickkit/core` and `@brickkit/cli` resolve to the workspace packages and
`effect`, `drizzle-orm` and `@effect/sql-sqlite-bun` to the versions in
`www/package.json`.

- Each block is its own module. A block cannot use a name from another block.
- ` ```ts nocheck ` skips a block.
- Lines above a `// ---cut---` line are hidden setup. They are checked, and the
  page and its Markdown twin do not show them.
- Blocks of other languages are not checked. A `tsx` block can import only what
  `www/package.json` installs, so add a dependency there or use `nocheck`.

The landing page code samples live in `src/lib/landing-source.ts`, and the same
command checks them. Their copy and results are in `src/lib/landing-content.ts`.
The dashboard screenshots in `public/home` come from a real `brick dev` run.

## API reference

`content/docs/reference/api/` is generated, not committed. `bun run api:generate`
reads every export of each package entry point in `scripts/api-reference/entries.ts`
with ts-morph and writes one page per entry point, using the JSDoc above each
export: the first paragraph is the summary, `@param name - text`, `@returns`,
`@throws`, `@example`, `@deprecated`, and `{@link Name}` are rendered, and
`@internal` leaves an export out. Names re-exported from another package are
listed in a table. `dev`, `docs:check`, and `types:check` run it first, so edit the
comment in the source, not the page. `docs:check` fails when an exported function
has no description; `bun scripts/generate-api-reference.ts --coverage` lists them.

## Check the snippets

A page with `snippets: checked` in its frontmatter has its `ts` and `tsx` blocks
typechecked by `bun scripts/check-doc-snippets.ts` (run by `docs:check`, after
`bun run build`). The blocks are checked inside `www`, so a package a block
imports must be in `www/package.json`.

- A block without a `title` is its own module.
- Blocks with a `title` are the files of one project. The title is the file's
  path, and a later block with the same title is the next version of that file.
  Each block is checked with the other titled blocks of its page as they stand
  at that block, so `import { notes } from "./notes"` resolves. Give a block the
  whole file, not a piece of it.
- Lines above `// ---cut---` are hidden setup: checked, not shown.
- `nocheck="why"` skips a block and names the reason. A skipped block is not a
  file of the page. Use it for a piece of a file, code with names the page does
  not define, code an API removed, or imports of files a tool generates.
  `nocheck` without a reason fails the check.

## Page titles and sidebar labels

A page's `title` is its heading, its browser tab, its search result and its
`llms.txt` entry. Set `sidebarTitle` in the frontmatter when the sidebar should
say something shorter. The four tab index pages do: `title: CLI overview` and
`sidebarTitle: Overview`.

## Markdown for agents

`/llms.txt` links to every page. `/llms-full.txt` concatenates pages in sidebar
order. `/docs/<slug>.md` returns one page as Markdown. The page URL itself always
returns HTML, because Cloudflare serves the prerendered file before the worker.

## Prerendering

The build prerenders every docs page, `/docs` and `/docs/**`, including the
generated API reference, to static HTML (`scripts/docs-pages.ts` lists them from
`content/docs`, since a crawl never reaches pages in a root folder like the API
reference). A page that fails to render fails the build. The `/docs/<slug>.md`
routes stay with the server.

Check the Markdown URLs against a deployment with
`bun run docs:http-check https://<deployment>`.

`bun run docs:check` renders every docs page and runs markdown renderer tests.
The production build runs this check too. Dynamic MDX expressions and components
without renderable content fail the check instead of disappearing from exports.
Code tabs flatten to labeled code blocks, callouts become blockquotes, and cards
become links. `DatabaseTable` exports render the same schema fields as the HTML component.

With the site running, verify every exported URL:

```bash
bun run docs:http-check http://localhost:3000
```

The installable Brick agent skill lives in `../skills/brick`. `docs:check`
typechecks its code blocks too. The `for-ai-agents` docs page includes project instructions and MCP setup.

## Interactive tutorial

`/tutorial` is a lesson-by-lesson tutorial that runs the learner's Brick app in their browser. A Web Worker loads the repo's `@brickkit/core` with `effect`, Drizzle and `wa-sqlite` (an in-memory SQLite), transpiles the learner's files with sucrase, and answers requests with `app.fetch`. Each lesson's assignment is checked by code that sends requests to that app.

A lesson is a folder in `content/tutorial/NN-slug/`. The `NN` prefix orders it, and the URL is `/tutorial/slug`:

```text
lesson.md           frontmatter (title, description), the text, then "## Assignment"
start/src/*.ts      the files the editor opens with; src/app.ts must export default Brick.App(...)
solution/src/*.ts   the answer, with the same paths (it may add files)
checks.ts           export default checks([check(title, async (api) => { ... })])
```

A lesson that builds on the last one copies the last one's `solution/` into its `start/`. Databases are always `sqlite: ":memory:"`. `src/tutorial/checks.ts` documents the check API. A failing check explains in plain words what to change.

`bun run tutorial:build` bundles the worker into `public/tutorial-runtime/` (not committed). `dev`, `build` and `types:check` run it. `test/tutorial.test.ts` builds it, loads it in a Bun `Worker` without `process` or `Buffer`, and checks for every lesson that the solution passes every check, that the start files fail at least one, and that both load. Run it after a framework change: a lesson that no longer works fails the test. The solution files are typechecked with the rest of `www`. Start files are not, since they are unfinished.

A node builtin that `@brickkit/core` newly imports needs a browser shim in `tutorial-runtime/shims/`, or the build fails and names it.

## Examples catalog

`/examples` lists every `examples/<slug>/` folder that has a
`brick.example.json`; adding one adds the example without touching site code.
`bun run examples:generate` (run by `dev`, `build` and `types:check`) loads each
example's entry in a subprocess and writes the architecture to
`src/generated/`, so the site never runs example code at request time.

```json
{
  "title": "Showcase",
  "description": "One sentence for the card and page header.",
  "tags": ["Events"],
  "features": ["Shown as a list on the card and detail page"],
  "stack": ["Bun", "SQLite"],
  "howItWorks": ["One step of the request or event flow, in order"],
  "customize": [
    { "file": "src/app.ts", "change": "What to change first, in this file" }
  ],
  "docs": [
    { "title": "Events and listeners", "href": "/docs/events-and-listeners" }
  ],
  "entry": "src/app.ts",
  "image": "docs/dashboard.png",
  "demo": "https://example.com",
  "order": 1
}
```

`tags` link to a docs page through the table in `src/lib/examples.ts`; a tag
that is not in the table shows as plain text. Every `customize` file must exist
in the example folder, or `examples:generate` fails.

`image` and `demo` are optional. `image` is a path inside the example folder,
such as a dashboard screenshot; the page shows it instead of the service graph
at the top and moves the graph further down. When `demo` is set, the page shows
a "Live demo" button and the card is marked as live.

`entry` is a module that exports a App (`default` or `app`), a
`buildApp()` factory, or `Brick.Service` services. It must not call `listen()`.

## Document database schemas

Add a `### Schema` section to every guide that creates or requires a table.
`DatabaseTable` is registered globally for MDX. Use SQL column names and match
constraints to the Drizzle declaration. Set `isOptional` for nullable columns;
label `$defaultFn` values as application defaults.

```mdx
### Schema

export const exampleFields = [
  {
    name: "id",
    type: "text",
    description: "Row identifier.",
    isPrimaryKey: true,
  },
  {
    name: "parent_id",
    type: "text",
    description: "Parent row.",
    isForeignKey: true,
    references: { table: "parents", field: "id" },
  },
  {
    name: "enabled",
    type: "boolean",
    description: "Whether enabled.",
    isOptional: true,
    defaultValue: false,
  },
];

<DatabaseTable name="examples" fields={exampleFields} />
```

Fields support `isPrimaryKey`, `isUnique`, `isForeignKey`, `references`,
`isOptional`, and `defaultValue`. Foreign-key badges link to the referenced
`DatabaseTable` on the same page. Include that table on the page when you use
`references`. Describe logical relationships in prose when the schema does
not declare a SQL foreign key.

The component renders a Markdown table in `/docs/*.md` and `/llms-full.txt`
through the docs Markdown renderer. Field arrays must use static values so
the renderer can read them at build time without running JavaScript.

Run the component checks with `bun test test` from `www`.

## Analytics (Umami)

Page views and custom events go to our self-hosted Umami instance
(`https://unami.rega.run`). The tracker script is in the `<head>` of
`src/routes/__root.tsx`. Keep it out of `head()`: the router runs those scripts
again on every navigation, and each run counts the page once more.
`data-domains` is the production hostname (`www.brickkit.dev`), so local dev,
previews and forks never send events.

TanStack Router client-side navigation is tracked automatically — Umami
watches the History API, so don't call `umami.track()` for page views (that
would double-count).

Custom events (`src/lib/analytics.ts` `trackEvent` + `data-umami-event`):

- `copy-install-command` (install command copy button)
- `copy-agent-prompt` (copy button of the agent prompt on the landing page)
- `hero-tutorial`, `hero-agent-prompt` (the two landing page hero buttons)
- `ask-ai-open`, `ask-ai-message` (AI chat)
- `docs-copy-markdown`, `docs-edit-github` (docs page actions)
- `example-open` (examples catalog cards)
- `search-open` (docs search trigger)
- `github-click` (outbound GitHub links)

Umami is cookieless. The footer notes this.

Optional ad-blocker proxy: serve `src` from the first-party `/stats` base
(e.g. `https://www.brickkit.dev/stats`) so it stays first-party
(`/stats/script.js`) with `data-host-url` sending to `/stats/api/send` on our
domain. Proxy `/stats/script.js` → the Umami instance's `/script.js` and
forward `/stats/api/send` → the Umami instance's `/api/send` (`/api/collect`
is the legacy endpoint).

## Deploy targets

The site deploys as a Cloudflare Worker with static assets (Nitro `cloudflare_module`, config in `wrangler.json`):

```sh
bun run --cwd www build
bun run --cwd www deploy   # build, then wrangler deploy
```

Workers Builds settings: root directory `www`, build command `bun run build`, deploy command `bunx wrangler deploy`, `BUN_VERSION` of the repo's Bun.

The AI chat (`/api/chat`) reads these secrets from the Worker environment. Set them with `wrangler secret put <NAME>` (run in `www`), or in `.dev.vars` for `wrangler dev`:

- `OPENAI_API_KEY`
- `OPENAI_BASE_URL`
- `OPENAI_MODEL`

`wrangler.json` has no comments on purpose: Nitro merges it into `.output/server/wrangler.json`, and its parser rejects the trailing commas the formatter adds to `.jsonc`.
