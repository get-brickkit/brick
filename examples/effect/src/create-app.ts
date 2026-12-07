import { createHash, timingSafeEqual } from "node:crypto";
import {
  brick,
  crud,
  defineDatabase,
  defineSchedule,
  defineService,
  middleware,
  NotFound,
  syncSchema,
  Unauthorized,
} from "@brickkit/core";
import { desc, eq } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";
import { liveProbe, Probe } from "./probe";
import { checks, monitors, schedules } from "./schema";

export interface MonitorAppOptions {
  path: string;
  probe?: Layer.Layer<Probe>;
  serviceName?: string;
  dispatch?: { timer?: boolean };
  /** The secret an admin sends in `x-admin-token`. Defaults to `ADMIN_TOKEN`; without one nobody is admin. */
  adminToken?: string;
}

/** Whether the request carries the admin token. A demo gate: a real app verifies a session or a signed token. */
class AdminClaim extends Context.Service<
  AdminClaim,
  { readonly claimsAdmin: boolean }
>()("uptime/AdminClaim") {}

const publicUrl = (value: string) =>
  Effect.sync(() => {
    if (!URL.canParse(value)) return "";
    const url = new URL(value);
    url.username = url.password = url.search = url.hash = "";
    return url.toString();
  });

const Check = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.NullOr(Schema.Number),
  latencyMs: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
});

export function createMonitorApp(options: MonitorAppOptions) {
  const database = defineDatabase({
    sqlite: options.path,
    tables: { monitors, checks, schedules },
  });
  const migrated = Layer.effectDiscard(syncSchema(database)).pipe(
    Layer.provide(database.layer),
  );

  const adminToken = options.adminToken ?? process.env.ADMIN_TOKEN;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const Admin = middleware({
    provides: AdminClaim,
    resolve: ({ request }) =>
      Effect.sync(() => ({
        claimsAdmin:
          !!adminToken &&
          timingSafeEqual(
            digest(request.headers.get("x-admin-token") ?? ""),
            digest(adminToken),
          ),
      })),
  });

  const service = defineService(options.serviceName ?? "uptime", {
    database,
    middleware: [Admin],
  });

  crud(service, {
    name: "monitor",
    table: monitors,
    id: monitors.id,
    access: "public",
    operations: { update: false, delete: false },
    fields: {
      id: { read: true },
      name: { read: true, create: true },
      url: {
        read: true,
        create: true,
        schema: Schema.String,
        scrub: ({ value }) => publicUrl(String(value)),
      },
    },
  });

  const probe = (monitor: typeof monitors.$inferSelect) =>
    Effect.gen(function* () {
      const { get } = yield* Probe;
      const db = yield* database.Database;
      const outcome = yield* get(monitor.url).pipe(
        Effect.map((answer) => ({
          ok: answer.status < 400,
          status: answer.status,
          latencyMs: answer.latencyMs,
          error: null,
        })),
        Effect.catchTag("ProbeFailed", (failed) =>
          Effect.succeed({
            ok: false,
            status: null,
            latencyMs: null,
            error: failed.reason,
          }),
        ),
      );
      yield* db.insert(checks).values({
        monitorId: monitor.id,
        checkedAt: Date.now(),
        ...outcome,
      });
      return outcome;
    });

  service.action({
    name: "check",
    input: Schema.Struct({ id: Schema.String }),
    output: Check,
    execute: function* ({ input, ctx }) {
      const [monitor] = yield* ctx.db
        .select()
        .from(monitors)
        .where(eq(monitors.id, input.id))
        .limit(1);
      if (!monitor) return yield* new NotFound({ message: "No such monitor" });
      return yield* probe(monitor);
    },
  });

  service.action({
    name: "status",
    method: "GET",
    input: Schema.Struct({ id: Schema.String }),
    execute: function* ({ input, ctx }) {
      const [last] = yield* ctx.db
        .select()
        .from(checks)
        .where(eq(checks.monitorId, input.id))
        .orderBy(desc(checks.checkedAt))
        .limit(1);
      if (!last) return yield* new NotFound({ message: "Not checked yet" });
      return last;
    },
  });

  service.action({
    name: "clearChecks",
    guard: function* () {
      if (!(yield* AdminClaim).claimsAdmin)
        return yield* new Unauthorized({ message: "Admin token required" });
    },
    execute: function* ({ ctx }) {
      yield* ctx.db.delete(checks);
      return { cleared: true };
    },
  });

  const app = brick({
    services: [service],
    layer: Layer.merge(options.probe ?? liveProbe, migrated),
    events: {
      schedules: [
        defineSchedule({
          name: "check-all",
          every: "1m",
          run: function* () {
            const db = yield* database.Database;
            const all = yield* db.select().from(monitors);
            yield* Effect.forEach(all, probe, {
              concurrency: 4,
              discard: true,
            });
          },
        }),
      ],
      ...(options.dispatch ? { dispatch: options.dispatch } : {}),
    },
    requestLogging: false,
    docs: false,
  });
  return { app, database };
}
