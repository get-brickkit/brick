---
title: Actions
description: Add an action with a typed input, call it, and read the error Brick sends for a bad call.
---

An action is one typed call. You declare its `name`, the `input` it accepts and what it does in `execute`, and Brick turns the declaration into a route. The action `create` of the service `notes` answers `POST /api/notes/create`.

The `input` is a schema from `effect/Schema`. Brick decodes each call with it before `execute` runs. A call that does not fit never reaches your code. It gets a `400` answer that lists every problem with its path in the body:

```json
{
  "name": "ValidationError",
  "code": "VALIDATION_FAILED",
  "message": "Validation failed for action 'create' input",
  "status": 400,
  "errors": [
    {
      "path": "/title",
      "message": "Expected string length greater or equal to 1"
    }
  ]
}
```

`execute` returns an Effect. When there is nothing to wait for, `Effect.succeed(value)` is enough. The value becomes the JSON of the answer.

`public: true` lets anyone call the action. Lesson 6 shows how to sign callers in.

## Assignment

1. In `src/notes.ts`, add an action named `create` to `notesService`. Make it `public`.
2. Give it an `input` with a `title` and a `body`, both strings. Use `Schema.String.check(Schema.isMinLength(1))` for the title, so an empty title fails.
3. Return the note from `execute`: an `id` made with `crypto.randomUUID()`, the title and the body.
4. Send `POST /api/notes/create` with a title and a body. Then send an empty title and read the `400` answer.
