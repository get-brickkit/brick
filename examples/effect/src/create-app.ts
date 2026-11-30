import { createHash, timingSafeEqual } from "node:crypto";
import {
  brick,
  defineDatabase,
  defineSchedule,
  defineService,
  desc,
  eq,
  syncSchema,
  t,
} from "@brickkit/core";
import { crud } from "@brickkit/crud";
import { Effect, type Layer } from "effect";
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

const publicUrl = (value: string) =>
  Effect.sync(() => {
    if (!URL.canParse(value)) return "";
    const url = new URL(value);
    url.username = url.password = url.search = url.hash = "";
    return url.toString();
  });

export function createMonitorApp(options: MonitorAppOptions) {
  const database = defineDatabase({
    path: options.path,
    tables: { monitors, checks, schedules },
  });
  const db = database.getDb();
  syncSchema(database.tables, db);

  // A demo gate: a real app would verify a session or a signed token.
  const adminToken = options.adminToken ?? process.env.ADMIN_TOKEN;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const service = defineService(options.serviceName ?? "uptime", {
    database,
    context: (ctx) =>
      Effect.sync(() => ({
        claimsAdmin:
          !!adminToken &&
          timingSafeEqual(
            digest(ctx.request?.headers.get("x-admin-token") ?? ""),
            digest(adminToken),
          ),
      })),
  });

  service.resource({ name: "monitor", table: monitors, id: monitors.id }).use(
    crud({
      access: "public",
      operations: { update: false, delete: false },
      fields: {
        id: { read: true },
        name: { read: true, create: true },
        url: {
          read: true,
          create: true,
          schema: t.String(),
          scrub: ({ value }) => publicUrl(String(value)),
        },
      },
    }),
  );

  const load = (id: string) =>
    Effect.promise(() =>
      db.select().from(monitors).where(eq(monitors.id, id)).limit(1),
    ).pipe(Effect.map((rows) => rows[0]));

  const probe = (monitor: typeof monitors.$inferSelect) =>
    Effect.gen(function* () {
      const { get } = yield* Probe;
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
      yield* Effect.promise(() =>
        db.insert(checks).values({
          monitorId: monitor.id,
          checkedAt: Date.now(),
          ...outcome,
        }),
      );
      return outcome;
    });

  service.action({
    name: "check",
    input: t.Object({ id: t.String() }),
    output: t.Object({
      ok: t.Boolean(),
      status: t.Union([t.Number(), t.Null()]),
      latencyMs: t.Union([t.Number(), t.Null()]),
      error: t.Union([t.String(), t.Null()]),
    }),
    execute: ({ input, error }) =>
      Effect.gen(function* () {
        const monitor = yield* load(input.id);
        if (!monitor) return error.NOT_FOUND("No such monitor");
        return yield* probe(monitor);
      }),
  });

  service.action({
    name: "status",
    method: "GET",
    input: t.Object({ id: t.String() }),
    execute: ({ input, error }) =>
      Effect.gen(function* () {
        const [last] = yield* Effect.promise(() =>
          db
            .select()
            .from(checks)
            .where(eq(checks.monitorId, input.id))
            .orderBy(desc(checks.checkedAt))
            .limit(1),
        );
        if (!last) return error.NOT_FOUND("Not checked yet");
        return last;
      }),
  });

  service.action({
    name: "clearChecks",
    authorize: ({ ctx }) =>
      Effect.succeed((ctx as { claimsAdmin?: boolean }).claimsAdmin === true),
    execute: () =>
      Effect.promise(() => db.delete(checks)).pipe(
        Effect.as({ cleared: true }),
      ),
  });

  const app = brick({
    services: [service],
    layer: options.probe ?? liveProbe,
    events: {
      schedules: [
        defineSchedule({
          name: "check-all",
          every: "1m",
          run: () =>
            Effect.promise(() => db.select().from(monitors)).pipe(
              Effect.flatMap((all) =>
                Effect.forEach(all, probe, { concurrency: 4, discard: true }),
              ),
            ),
        }),
      ],
      ...(options.dispatch ? { dispatch: options.dispatch } : {}),
    },
    requestLogging: false,
    docs: false,
  });
  return { app, database };
}
