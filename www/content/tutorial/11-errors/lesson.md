---
title: Your own errors
description: Declare an error class, so a client can tell one failure from another and read its details.
---

`NotFound` and the other standard errors cover the common cases. When a client must react to one case in its own way, declare an error class for it. Brick sends the code, status and fields of the class, and lists the error in the OpenAPI document.

```ts
class TooManyPinned extends Schema.TaggedError<TooManyPinned>()(
  "TooManyPinned",
  { message: Schema.String, limit: Schema.Number },
  { httpApiStatus: 409 },
) {}
```

The first argument is the tag. Brick turns it into the `code` of the answer in screaming snake case, so `TooManyPinned` answers `TOO_MANY_PINNED`. `httpApiStatus` is the status, from 400 to 599. The fields other than `message` become the `details` of the answer, so a client reads the limit without parsing text.

An action lists the classes it can fail with in `errors`. It fails with `return yield*`, as with `NotFound`:

```ts
export const pin = notesService.action({
  name: "pin",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  errors: [TooManyPinned],
  execute: function* ({ input }) {
    // ...
    return yield* new TooManyPinned({ message: "Unpin a note first", limit });
  },
});
```

The fourth pin then answers:

```json
{
  "name": "ActionExecutionError",
  "code": "TOO_MANY_PINNED",
  "message": "Unpin a note first",
  "status": 409,
  "details": { "limit": 3 }
}
```

A `throw` is different. Brick treats a thrown error as a bug. It logs the error with its stack trace and answers `500` with the message `Internal Server Error`. The real message stays in the log, so a failed database query cannot show a table name to a client. The page [Errors](/docs/errors) covers the rest.

## Assignment

1. Pin four notes with `POST /api/notes/pin` and the ids `a`, `b`, `c` and `d`. The fourth answers `500`. Find the reason in the console.
2. In `src/notes.ts`, declare `TooManyPinned` with the tag `TooManyPinned`, the fields `message` (a string) and `limit` (a number), and the status `409`.
3. Add `errors: [TooManyPinned]` to `pin`. Replace the `throw` with `return yield* new TooManyPinned(...)`, with the message `Unpin a note first` and the `limit`.
4. Pin four notes again. The fourth answers `409` with the code `TOO_MANY_PINNED`.
