---
title: Resources
description: Replace three hand-written actions with one crud resource that also filters and updates.
---

Most services end up with the same actions: create, read, list, update, delete. `Brick.crud` writes them from the table. One call gives you eight actions, each with a route, an input check and an OpenAPI entry:

| Operation | Route                        |
| --------- | ---------------------------- |
| `create`  | `POST /api/notes/note`       |
| `get`     | `GET /api/notes/note/:id`    |
| `list`    | `POST /api/notes/note/query` |
| `update`  | `PATCH /api/notes/note/:id`  |
| `delete`  | `DELETE /api/notes/note/:id` |

`list` is a `POST` because its filter is a JSON tree, which a query string carries badly.

A resource denies everything by default. `access: "public"` lets anyone call it, and each entry of `fields` turns on what callers may do with one column: `read`, `create`, `update`, `filter` and `sort`. A column with no entry does not exist for callers.

```ts
export const note = Brick.crud(notesService, {
  name: "note",
  table: notes,
  access: "public",
  fields: {
    id: { read: true },
    title: { read: true, create: true, update: true, filter: ["contains"] },
  },
});
```

## Assignment

1. In `src/notes.ts`, delete the `create`, `list` and `get` actions. `crud` replaces them.
2. Add a `crud` resource named `note` for the `notes` table with `access: "public"`.
3. Let callers `read` every column. Let them `create` and `update` the title and the body, `filter` the title with `contains`, and `sort` by `createdAt`.
4. Create two notes with `POST /api/notes/note`. Then find one with `POST /api/notes/note/query` and a filter:

   ```json
   { "where": { "field": "title", "op": "contains", "value": "Gro" } }
   ```
