# Page templates

This file is not published. Copy the template for the page you write. A page has one mode, so split a page that needs two and link them.

Rules for every page:

- Frontmatter has a `title` and a one-line `description`. The title is the sidebar label. The description says what the reader gets, in one sentence.
- Show code within the first screen. Prose before the first code block is two or three sentences.
- Headings are H2 and H3 only, in sentence case. The page title is the H1. An H2 states the task or the point, such as "Refuse a call from a guest", not "Overview".
- End with a `## Next` list of two or three links. Each link text says where it goes.
- Write to "you" in the present tense. One instruction per sentence. Name each thing once and keep the name.
- Never write "simply", "easy", "just", or "quickly" in a procedure. Cut filler, figures of speech, and em dashes before you commit.
- Set `snippets: checked` in the frontmatter once the page's `ts` blocks compile against the real packages. See "Check the snippets" in `www/README.md`.
- Set `draft: true` on a page with no content yet. A draft is hidden from the sidebar, search, the sitemap, and `llms.txt`. Remove it when the page is written.

## Explanation page

Docs, CLI, Dashboard, Client, and Plugins pages. It builds understanding of one bounded topic. It has no procedure. Link to a guide for the steps.

````md
---
title: Guards
description: How a guard decides whether a caller may run an action.
snippets: checked
---

Two or three sentences: what the thing is and why it exists.

```ts
// The smallest example that shows the idea, 5 to 15 lines.
```

## A guard runs before the action

Why it works this way, the rule, and one example.

## The design has limits

Tradeoffs, alternatives, and what the design does not do. An opinion is allowed here.

## Next

- [Authentication](/docs/authentication) shows how the caller is resolved.
- [Guard an action](/docs/guides) is the recipe for one task.
````

## How-to guide

Guides tab. It solves one task for a reader who knows the basics. Name it by the task: "Paginate a list", not "Pagination".

````md
---
title: Paginate a list
description: Return a page of rows and a cursor for the next page.
snippets: checked
---

One sentence on when you need this. Then the code that does it.

```ts
// The finished result first, or the first step.
```

## Add the cursor to the input

Each H2 is one action in the imperative. Short steps. Allow a fork: "If you use PostgreSQL, ...".

## Return the next cursor

The next action.

## Next

- [Input and output](/docs/input-and-output) explains the schemas used here.
````

## Tutorial

One tutorial, at `docs/tutorial`. The reader builds one thing and sees a result at every step.

````md
---
title: Tutorial
description: Build a REST API with a database in about 20 minutes.
snippets: checked
---

Say what the reader will build and what they need. Show the finished request and response first.

```sh
curl localhost:3000/api/articles
```

## Create the project

Run a command. Say what the reader should see: "The terminal prints `Listening on :3000`."

## Add a resource

Another command or code block, then the visible result. Explain nothing beyond one clause and a link.

## Next

- [Services and actions](/docs/services-and-actions) explains what you wrote.
- [Guides](/docs/guides) has recipes for the next task.
````

## Reference page

Reference tab. It lists facts for lookup. It is dry, complete, and mirrors the structure of the thing it describes. Generated pages under `reference/api` come from JSDoc, so edit the source comment, not the page.

````md
---
title: Error catalog
description: Every error Brick returns, with its code, status, and fix.
---

One sentence on what the page lists and how it is ordered.

| Code        | Status | Cause                     | Fix              |
| ----------- | ------ | ------------------------- | ---------------- |
| `FORBIDDEN` | 403    | A guard refused the call. | Check the guard. |

## `FORBIDDEN`

Facts only: signature or shape, options, defaults, errors. No opinion and no steps.

```ts
// An exact example of the shape.
```

## Next

- [Errors](/docs/errors) explains how errors flow through an action.
````
