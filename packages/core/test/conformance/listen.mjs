// Small apps of the conformance suite that need a process of their own.
import { pgTable, text } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import * as Brick from "../../dist/index.js";
import { freePort } from "./own-port.mjs";

const [mode, port] = process.argv.slice(2);
// A plugin that is slow to start: no request builds it, so only the server's wait does.
let state = "starting";
const plugin = Brick.Plugin({
  name: "test/slow",
  app: ({ on }) => {
    on("start", () =>
      Effect.sleep(mode === "slow" ? 400 : 0).pipe(
        Effect.andThen(Effect.sync(() => void (state = "ready"))),
      ),
    );
  },
});
// Its events would start once the app is ready. Nothing asks this database, which is not there.
const events = mode === "stopped" && {
  database: Brick.Database("shop", {
    postgres: "postgres://127.0.0.1:1/none",
    tables: {
      notes: pgTable("notes", { id: text("id") }),
      outbox: Brick.outboxTable("postgres"),
    },
  }),
};
const service = Brick.Service("one", { ...events });
if (events) service.listener({ name: "all", on: "*", run: () => Effect.void });
service.action({
  name: "read",
  method: "GET",
  execute: () => Effect.sync(() => state),
});
const app = Brick.App({
  services: [service],
  requestLogging: false,
  plugins: [plugin()],
});
const other = await freePort();
// `serve` rejects where `start` does.
if (mode === "taken-served")
  await app
    .serve({ port: Number(port) })
    .catch((error) => console.log(`serve: ${error.message}`));
else console.log(`port ${app.listen(Number(port ?? (await freePort()))).port}`);
// In the same turn, before anybody knows that the first port is taken.
if (mode === "replaced") console.log(`port ${app.listen(other).port}`);
// Before anything of it is ready.
if (mode === "stopped") await app.stop();
// `start` reports what `listen` could not throw.
if (mode === "taken-awaited")
  await app.start().catch((error) => console.log(`start: ${error.message}`));
process.once("SIGTERM", () => void app.stop());
