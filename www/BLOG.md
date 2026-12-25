# Publishing on the BrickKit blog

The blog lives at `/blog`. Posts are MDX files in `content/blog`; the filename
becomes the URL slug. Keep posts directly in this directory.

Create a file such as `content/blog/how-to-send-an-email.mdx`:

```md
---
title: "How to send an email from a listener"
description: "A short summary for the blog index and search previews."
date: "2026-12-25"
category: guide
author: "BrickKit team"
snippets: checked
---

State the problem, then show the code that solves it.
```

Use `category: release` for framework upgrades and `category: guide` for articles
about building with BrickKit. `version` and `author` are optional; the author
defaults to `BrickKit team`. Dates use `YYYY-MM-DD`. The collection validates
metadata during content generation. Posts appear newest first, with a stable
slug order for posts published on the same day.

Use fenced code blocks with language names for syntax highlighting. Link to
documentation with `/docs/...` URLs. Adding a file automatically adds it to the
index; no registry or route edits are needed.

From the repository root, verify content and build the site:

```sh
bun run --cwd www types:check
bun run --cwd www build
```

Commit the post with the site changes and deploy the website to publish it.
The npm release workflow does not write or publish blog posts automatically.
