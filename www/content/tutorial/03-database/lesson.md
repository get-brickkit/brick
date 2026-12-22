---
title: A database
description: Declare a SQLite database, give it to the service, and store each note in it.
---

A service reads and writes one database. `Brick.Database` takes a name and your Drizzle tables. In a project, the name is also the folder of the database's migrations. Nothing connects yet: the connection opens when the app starts.

```ts
export const database = Brick.Database("notes", {
  sqlite: ":memory:",
  tables: { notes },
});
```

`:memory:` keeps the data in memory, so it is gone when you reload the tutorial. On your own machine you pass a file path such as `notes.sqlite`.

Pass the handle to the service, and every action of the service reads the database as `ctx.db`. `ctx.db` is a Drizzle database whose queries are Effects. `yield*` runs one and gives back its rows.

The table must exist before the first request. `Brick.syncSchema(database)` creates every table that is missing. Wrap it in a layer and give the layer to `Brick.App()`, and it runs when the app starts:

```ts
export const Migrated = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
  Layer.provide(database.layer),
);
```

`src/schema.ts` holds the `notes` table. `src/notes.ts` already has a `list` action that reads every note. It answers `500` until the service has a database.

## Assignment

1. In `src/notes.ts`, declare `database` with `Brick.Database("notes", { ... })`: `sqlite: ":memory:"` and `tables: { notes }`.
2. Declare `Migrated` as shown above, and give it to `Brick.App()` in `src/app.ts` as `layer`.
3. Give `database` to the service: `Brick.Service("notes", { database })`.
4. Change `create` to store the note. Make `execute` a generator, `yield*` an insert and return the first row:

   ```ts
   execute: function* ({ input, ctx }) {
     const [note] = yield* ctx.db.insert(notes).values(input).returning();
     return note!;
   },
   ```

5. Send `POST /api/notes/create` twice. Then send `GET /api/notes/list` and find both notes.
