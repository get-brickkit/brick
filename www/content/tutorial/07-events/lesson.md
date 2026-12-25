---
title: Events
description: Record an event in the same transaction as the write, and run a listener after the commit.
---

An event says that something happened, such as `notes.created`. A listener reacts to it: it sends an email, updates a counter or calls another service. The request that caused the event does not wait for its listeners.

Brick writes each event to an outbox table in the same transaction as your data. If the write rolls back, the event rolls back with it. If the process dies after the commit, the event is still in the table, and the next process delivers it. No listener hears about a change that did not happen, and none misses one that did.

Three pieces make it work:

- The outbox table. `outboxTable("sqlite")` is in `src/schema.ts`. Add it to the database's `tables`.
- The event. Declare it on the service with a schema for its payload. `emitEvent(notesService.events.created, payload)` checks the payload against the schema and records it.
- The listener. `notesService.listener` names it, says which event it hears and runs an Effect for each one. The app delivers to every listener of its services.

A `crud` resource has hooks that run inside the write's transaction. `afterCreate` receives the row it wrote, so it is the place to emit:

```ts
afterCreate: ({ row }) =>
  Brick.emitEvent(notesService.events.created, {
    id: String(row.id),
    title: String(row.title),
  }),
```

The `feed` action is written for you. It lists the rows of the `activity` table, which is what your listener writes.

The feed is shared: `activity` has no owner, so Bob sees the title of each note that Alice creates. That is fine for this demo, and wrong for private notes. In a real app, put the `ownerId` in the event, store it in `activity`, and filter `feed` by `Actor`, as the `scope` of `note` does.

## Assignment

1. In `src/notes.ts`, add `outbox` to the tables of `database`. Import it from `./schema`.
2. Declare the event on the service: `events: { created: Schema.Struct({ id: Schema.String, title: Schema.String }) }`.
3. Add an `afterCreate` hook to the resource that emits `created` with `Brick.emitEvent`.
4. In `src/jobs.ts`, declare a listener named `record-activity` on `notesService`, for `notesService.events.created`. It reads the database from `ctx.db` and inserts `Note created: <title>` into `activity`.
5. In `src/app.ts`, add `import "./jobs";`, so the app runs the file that declares the listener.
6. Create a note as Alice with the header `authorization: Bearer alice-token`. Then send `GET /api/notes/feed` with the same header.
