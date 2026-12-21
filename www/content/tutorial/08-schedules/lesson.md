---
title: Schedules
description: Run an Effect every second, and watch it delete old notes.
---

A schedule runs an Effect on a timer: at fixed times of day with `cron`, or at a fixed gap with `every`. Its state lives in a table, so each due time runs once however many processes run the app, and a restart carries on where the last process stopped.

```ts
export const purgeOldNotes = defineSchedule({
  name: "purge-old-notes",
  every: "1s",
  run: function* () {
    // ...
  },
});
```

A schedule has no request, so it has no `ctx`. It reaches the database the way a listener does, with `yield* database.Database`.

`every` takes a duration such as `"15m"` or `"6h"`. `cron` takes a cron expression such as `"0 3 * * *"`, every day at 03:00 UTC. A real purge runs once a night. This lesson runs it every second and expires notes after two seconds, so you can watch it work.

`Effect.log` prints to the Console tab. A schedule is the place to log what a run did.

## Assignment

1. In `src/schema.ts`, `schedules` is the table that holds schedule state. Add it to the tables of `database` in `src/notes.ts`.
2. In `src/jobs.ts`, define a schedule named `purge-old-notes` that runs `every: "1s"`.
3. In `run`, delete the notes created more than two seconds ago and log how many it deleted when that is more than zero:

   ```ts
   const db = yield * database.Database;
   const cutoff = new Date(Date.now() - 2000);
   const deleted =
     yield * db.delete(notes).where(lt(notes.createdAt, cutoff)).returning();
   ```

4. Give the schedule to `Brick.App()` as `events: { listeners: [recordActivity], schedules: [purgeOldNotes] }`.
5. Create a note as Alice, list the notes at once, and list them again a few seconds later. Open the Console tab to see the line the schedule logged.
