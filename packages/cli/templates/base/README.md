# {{name}}

A [Brick](https://www.brickkit.dev) app on Bun and Effect, with a todos service on {{database}}.

## Run it

```sh
{{setup}}bun dev
```

The API answers on <http://localhost:4000> and the dashboard on <http://127.0.0.1:9400>.

```sh
curl localhost:4000/api/todos/todo -H 'content-type: application/json' -d '{"title":"Write docs"}'
curl localhost:4000/api/todos/get-summary
```

## Scripts

| Script                | What it does                                                     |
| :-------------------- | :--------------------------------------------------------------- |
| `bun dev`             | Runs the app, restarts it on each change and opens the dashboard |
| `bun start`           | Runs the app as in production                                    |
| `bun test`            | Runs the tests{{testNote}}                                       |
| `bun run lint`        | Checks the code against Brick's `recommended` and `layout` rules |
| `bun run typecheck`   | Checks the types                                                 |
| `bun run db:generate` | Writes a migration after you change a table                      |
| `bun run db:migrate`  | Applies the migrations. The app also applies them when it starts |

## Layout

```text
brick.config.ts                         lint presets and paths
src/app.ts                              the one Brick.App() call
src/secrets.ts                          the environment variables, as Effect Config
src/services/todos/
  todos.service.ts                      the service and its database
  todos.events.ts                       the events it emits
  actions/get-summary.action.ts         an action, with its test beside it
  resources/todo/                       a resource: table, crud() and a command
  listeners/log-completed.listener.ts   reacts to an event after the commit
drizzle/main/                           migrations, written by `bun run db:generate`
_brick/services.gen.ts                  generated: imports every definition file
```

Each definition has one folder and one file suffix. [Project structure](https://www.brickkit.dev/docs/project-structure) explains the layout, and `bun run lint` checks it.

## Before you deploy

The todos resource is `access: "public"`, so anyone who can reach the API can create, edit and delete todos. Each operation allows 60 calls a minute per IP. Change it first:

- Put sign-in on the `todos` service as middleware, and replace `access: "public"` in `todo.resource.ts` with a guard.
- Check the rate limits. The `crud()` resource, `complete` and `getSummary` each allow 60 calls a minute per IP, counted in `memory()`. With more than one process, use `redis()` storage so they share one count.
- {{deployDatabase}}

## Next

- [Tutorial](https://www.brickkit.dev/docs/tutorial) explains each part.
- [Guides](https://www.brickkit.dev/docs/guides) has one recipe per task.
