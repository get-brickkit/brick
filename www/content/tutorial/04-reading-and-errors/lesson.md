---
title: Reading and errors
description: Read one note with a GET action, and fail with NotFound when it does not exist.
---

An action with `method: "GET"` reads its input from the query string. `get` below answers `GET /api/notes/get?id=…`. The `input` schema is the same as for a `POST`: Brick decodes the query string with it, and a missing `id` answers `400`.

```ts
export const get = notesService.action({
  name: "get",
  method: "GET",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  execute: function* ({ input, ctx }) {
    const [note] = yield* ctx.db
      .select()
      .from(notes)
      .where(eq(notes.id, input.id));
    // ...
  },
});
```

When the note does not exist, do not return `null` and do not `throw`. Fail with an error class instead:

```ts
execute: function* ({ input, ctx }) {
  // ...
  if (!note) return yield* new Brick.NotFound({ message: "No such note" });
  return note;
},
```

`Brick.NotFound` is one of the standard errors. Brick turns it into a `404` answer with a stable body: `name`, `code`, `message`, `status` and a `requestId`. A caller can read `code` without parsing the message. The page [Errors](/docs/errors) lists the others, such as `Forbidden` and `Conflict`.

## Assignment

1. In `src/notes.ts`, add a `GET` action named `get`. It is `public` and takes `id`, a string.
2. Select the note with `eq(notes.id, input.id)`. Import `eq` from `drizzle-orm`.
3. Return the note, or fail with `Brick.NotFound` and the message `No such note`.
4. Create a note, copy its `id`, and send `GET /api/notes/get?id=` with it. Then send an id that does not exist.
