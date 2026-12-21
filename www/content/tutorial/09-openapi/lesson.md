---
title: OpenAPI
description: Brick builds the API documentation from your declarations. Describe an action and read the result.
---

You have already written the documentation. Brick builds an OpenAPI 3.1 document from what each action declares: its route, its `input` and `output` schemas, its errors and whether it needs a signed-in caller. A running app serves the document at `/openapi.json` and a reference page at `/docs`.

Select `GET /openapi.json` in the request pane and send it. Every route of the app is in the answer, including the eight `crud` actions of `note`, each with `401` listed, because the service has middleware.

Two options make the document yours:

- `title` and `description` on `Brick.App()` describe the whole API.
- `description` on an action describes one operation. An `output` schema adds the success response, and `Schema.annotate({ description })` describes a field.

```ts
export const feed = notesService.action({
  name: "feed",
  method: "GET",
  description: "What the listeners recorded, oldest first.",
  output: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      message: Schema.String.annotate({ description: "What happened." }),
    }),
  ),
  // ...
});
```

An `output` schema does more than document. Brick checks every answer against it, and answers `500` when the action returns something else. The typed client reads the same schema, so the types a caller sees are the ones the server enforces.

## Assignment

1. In `src/app.ts`, give `Brick.App()` a `title` and a `description`.
2. In `src/notes.ts`, give the `feed` action a `description`.
3. Give it an `output` schema: an array of objects with a numeric `id` and a string `message`. Describe `message` with `annotate`.
4. Send `GET /openapi.json` and find `/api/notes/feed`. Its `200` response now has a schema.
