import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/sql/Postgres";
import * as Brick from "@brickkit/core";
import {
  checkConfigs,
  drainDue,
  type FilesIn,
  fireSchedule,
  needsOf,
  nextDueAt,
  RecordingHooks,
  withOptions,
  workflowDefinition,
} from "@brickkit/core/host";
import * as PgClient from "@effect/sql-pg/PgClient";
import type { HttpEffect } from "alchemy/Http";
import { Context, Duration, Effect, Layer, Stream } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { WorkflowEngine } from "effect/workflow";
import { cronTriggers, isDue, slotOf } from "./cron";
import { r2Driver } from "./files";
import {
  logged,
  makeFollowUps,
  MAX_DELAY_SECONDS,
  recordingHooks,
} from "./messages";
import {
  closeRefused,
  CONNECTIONS,
  remoteBroker,
  SocketsObject,
} from "./sockets";
import { storageDriver, StorageObject } from "./storage";

type Connection = Effect.Effect<Cloudflare.Hyperdrive.Connection, any, any>;
type Bucket = Effect.Effect<Cloudflare.R2.Bucket, any, any>;

type DatabaseNames<TNeeds> =
  TNeeds extends Brick.PostgresClient<infer Name> ? Name : never;
type FileNames<TNeeds> = TNeeds extends FilesIn<infer Name> ? Name : never;
/** What the app's `uses` name, less what this package provides. */
type Services<TNeeds> = Exclude<
  TNeeds,
  Brick.PostgresClient<any> | FilesIn<any> | WorkflowEngine.WorkflowEngine
>;

type LayerPart<TNeeds, TOut> = [Services<TNeeds>] extends [never]
  ? { readonly layer?: Layer.Layer<TOut, any, never> }
  : {
      /** Provides the services in the `uses` of the app's services. */
      readonly layer: Layer.Layer<TOut, any, never> &
        ([Exclude<Services<TNeeds>, TOut>] extends [never]
          ? unknown
          : {
              readonly "the layer does not provide a service in a service's `uses`": Exclude<
                Services<TNeeds>,
                TOut
              >;
            });
    };
type DatabasesPart<TNeeds> = [DatabaseNames<TNeeds>] extends [never]
  ? { readonly databases?: { readonly [name: string]: never } }
  : {
      /** The Hyperdrive connection of each database without a URL, by the name given to `Brick.Database`. */
      readonly databases: {
        readonly [Name in DatabaseNames<TNeeds>]: Connection;
      };
    };

/** What `Worker` takes. */
export type WorkerProps<TNeeds, TOut = never> = {
  /** `import.meta.url` of the file that exports the Worker: what Alchemy bundles. */
  readonly main: string;
  /** From `Brick.App()`. */
  readonly app: Brick.App<any, TNeeds>;
  /** Buckets you already have, by the name given to `files` of `@brickkit/files`. The others are created. */
  readonly files?: { readonly [Name in FileNames<TNeeds>]?: Bucket };
  /**
   * How long after an event is recorded the queue looks for it again, in case the
   * Worker died right after the commit. It must be longer than your longest
   * transaction, and at most 12 hours. Default: 15 minutes, the longest that
   * Cloudflare lets a queue or cron handler run.
   */
  readonly recoverAfter?: Duration.Input;
  /**
   * Where the Worker runs, such as `{ region: "aws:us-east-2" }`. Give the region of the
   * database: a request makes several queries, and each one pays the way there. Default:
   * near the caller.
   */
  readonly placement?: Cloudflare.WorkerProps["placement"];
} & DatabasesPart<TNeeds> &
  LayerPart<TNeeds, TOut>;

/** What the queue carries. It only says "look": the outbox and the schedule table hold the truth. */
type Message =
  | { readonly reason: "now" | "recover" | "follow-up" }
  /** A schedule whose cron came while the database was away. */
  | { readonly reason: "fire"; readonly schedule: string; readonly at: number };

/** How long after a failure of the database itself to look again. */
const OUTAGE_SECONDS = 30;

/**
 * Hyperdrive caches reads unless told not to, and then a page shows old data after
 * a write, and the outbox seems to have no retry due. One from `Connection.lookup` or
 * `Connection.ref` passes: each of its props is a value known only at deploy.
 *
 * @throws When it caches.
 */
export const checkCache = (
  name: string,
  props: Cloudflare.Hyperdrive.Connection["Props"] | undefined,
) => {
  if (props && !props.caching?.disabled)
    throw new Error(
      `Brick: the Hyperdrive connection of the database "${name}" caches reads, so an app would read what was there up to a minute ago, and a retry could be missed. Give it caching: { disabled: true }.`,
    );
};

/**
 * What the object of the sockets changes in the app: it serves, and leaves delivery to the Worker.
 * The Worker runs the same app, so when nothing listens there, nothing is lost: this `events` says so to an app
 * that would otherwise fail its emits under the role `api`. It starts no delivery in that role.
 */
export const inSocketsObject = (
  app: Brick.App<any, any>,
): Partial<Brick.AppOptions> => ({
  role: "api",
  // No broker: the connections are in this object.
  sockets: {},
  ...(!app.definition.events &&
    app.role !== "api" && {
      events: { dispatch: { timer: false } },
    }),
});

/** How long a run's claim is held by default. Under a longer one the look finds the claim, and comes back for its end. */
const CLAIM_MS = 60_000;

/**
 * A Cloudflare Worker that runs a Brick app, with what the app uses and nothing
 * else: a Queue for listeners and retries, a Cron Trigger per schedule, an R2
 * bucket per `files(name)` without a driver, and Durable Objects for storage, sockets and workflows. Each
 * `config` of the app becomes a secret of the Worker, read at deploy from the environment.
 *
 * @param id - Names the Worker in your Alchemy stack, and starts the names of what it creates.
 * @throws At deploy, when config is missing (naming all of it), when a schedule cannot be a Cron Trigger, when a database has a URL of its own, or when its Hyperdrive connection caches reads.
 * @example
 * const ShopHyperdrive = Cloudflare.Hyperdrive.Connection("ShopDb", { origin, caching: { disabled: true } });
 * export default BrickCloudflare.Worker("Shop", {
 *   main: import.meta.url,
 *   app,
 *   databases: { shop: ShopHyperdrive },
 *   layer: MailerLive,
 * });
 */
export function Worker<const TId extends string, TNeeds, TOut = never>(
  id: TId,
  props: WorkerProps<TNeeds, TOut>,
) {
  const { main, app, recoverAfter = "15 minutes", placement } = props;
  const databases = (props.databases ?? {}) as Record<string, Connection>;
  const givenBuckets = (props.files ?? {}) as Record<
    string,
    Bucket | undefined
  >;
  const own = (props.layer ?? Layer.empty) as Layer.Layer<never, any, never>;
  const recoverSeconds = Math.ceil(Duration.toSeconds(recoverAfter));
  if (!(recoverSeconds > 0 && recoverSeconds <= MAX_DELAY_SECONDS))
    throw new Error(
      `Brick: recoverAfter must be more than 0 and at most 12 hours, which is the longest a Cloudflare Queue delays a message.`,
    );
  for (const { name, database } of app.definition.services)
    if (database && !("Client" in database))
      throw new Error(
        `Brick: the database "${database.name}" of the service "${name}" opens its own connection, which a Worker cannot keep between events. Give it engine: "postgres" and no URL, and its Hyperdrive connection in \`databases\`.`,
      );
  const needs = needsOf(app);
  // An app that only records events (`dispatch: false`, the `api` role) leaves them to another process.
  const dispatches = app.definition.events?.dispatch === true;
  const triggers = dispatches ? cronTriggers(needs.schedules) : [];
  const workflows = dispatches
    ? [...needs.listeners, ...needs.schedules].filter((part) => part.workflow)
    : [];
  const runsWorkflows =
    workflows.length > 0 ||
    app.definition.services.some(({ uses }) =>
      uses.some(({ key }) => key === WorkflowEngine.WorkflowEngine.key),
    );
  const queued =
    dispatches && needs.listeners.length + needs.schedules.length > 0;

  const program = Effect.gen(function* () {
    const running = globalThis.__ALCHEMY_RUNTIME__;
    // Alchemy binds each `Config` that is read at deploy, as a secret.
    if (!running) yield* Effect.orDie(checkConfigs(needs.configs));
    const context = yield* Effect.context<never>();

    const clients: Layer.Layer<never>[] = [];
    // One event may hold six connections open at a time, and one is for the queue and the objects.
    const maxConnections = Math.max(1, Math.floor(5 / needs.databases.length));
    for (const { name, Client } of needs.databases) {
      const connection = yield* databases[name]!;
      if (!running) checkCache(name, connection.Props);
      const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(connection);
      clients.push(
        Layer.effect(Client)(PgClient.PgClient).pipe(
          Layer.provide(
            SQL.PostgresLayer({
              url: hyperdrive.connectionString,
              maxConnections,
            }),
          ),
        ) as never,
      );
    }
    const drivers: Layer.Layer<never>[] = [];
    for (const files of needs.files) {
      const { name } = files;
      const bucket = yield* (
        givenBuckets[name] ?? Cloudflare.R2.Bucket(`${id}-${name}`)
      );
      drivers.push(
        Layer.succeed(files)(yield* r2Driver(bucket, context)) as never,
      );
    }
    const storage =
      needs.storage && storageDriver(yield* StorageObject(id), context);

    const queue = queued
      ? yield* Cloudflare.Queues.Queue(`${id}Events`)
      : undefined;
    const writer = queue && (yield* Cloudflare.Queues.WriteQueue(queue));
    /** Alchemy's own `send` takes no delay. */
    const send = (message: Message, delaySeconds: number) =>
      writer
        ? writer.raw.pipe(
            Effect.flatMap((queue) =>
              Effect.promise(() => queue.send(message, { delaySeconds })),
            ),
            Effect.asVoid,
            Effect.provideContext(context as Context.Context<any>),
          )
        : Effect.void;
    const hooks = Layer.succeed(RecordingHooks)(
      queue
        ? recordingHooks({
            recover: send({ reason: "recover" }, recoverSeconds),
            now: send({ reason: "now" }, 0),
          })
        : {},
    );

    // Each workflow is a Durable Object class of the Worker, so the deploy has to hear of it. In the Worker the app registers its own.
    const engine = runsWorkflows
      ? yield* Layer.build(Cloudflare.Workflows.layerDurableObjectEngine())
      : Context.empty();
    if (!running)
      for (const part of workflows)
        yield* Layer.build(
          workflowDefinition(part).toLayer(() => Effect.void),
        ).pipe(Effect.provideContext(engine as Context.Context<any>));

    /** The app in this isolate, or in the object of its sockets, with what the platform gives it. */
    const start = (change: Partial<Brick.AppOptions>) =>
      Layer.build(
        Brick.layer(
          withOptions(app, (options) => ({
            ...options,
            ...(storage && { storage: Brick.Storage({ driver: storage }) }),
            ...(dispatches && {
              events: {
                ...options.events,
                dispatch: {
                  ...(typeof options.events?.dispatch === "object" &&
                    options.events.dispatch),
                  timer: false,
                },
              },
            }),
            ...change,
          })),
        ).pipe(
          Layer.provideMerge(HttpRouter.layer),
          Layer.provide(
            Layer.mergeAll(
              own,
              hooks,
              Layer.succeedContext(engine),
              HttpServer.layerServices,
              ...clients,
              ...drivers,
            ),
          ) as never,
        ) as Layer.Layer<Brick.RunningApp | HttpRouter.HttpRouter, unknown>,
      ).pipe(Effect.orDie);

    const sockets = needs.sockets
      ? yield* SocketsObject(
          id,
          Effect.map(
            start(inSocketsObject(app)),
            (built) => Context.get(built, Brick.RunningApp).app,
          ),
        )
      : undefined;

    // At deploy this program only declares: nothing is built, and nothing connects.
    const built = running
      ? yield* start(
          sockets
            ? {
                sockets: {
                  broker: remoteBroker(
                    (...message) =>
                      sockets.getByName(CONNECTIONS).publish(...message),
                    context,
                  ),
                },
              }
            : {},
        )
      : undefined;
    /** Suspended: at deploy there is no app to run it in, and nothing runs. */
    const run = <A>(effect: Effect.Effect<A, never, Brick.Events>) =>
      Effect.suspend(() => Context.get(built!, Brick.RunningApp).run(effect));

    const followUps = makeFollowUps();
    const followUp = (dueAt: Date | undefined) =>
      Effect.suspend(() => {
        const delay = followUps.next(dueAt);
        return delay === undefined
          ? Effect.void
          : Effect.tapCause(send({ reason: "follow-up" }, delay), () =>
              Effect.sync(followUps.failed),
            );
      });
    /** Asks for the next look when something is still open, also when the database cannot say. */
    const settle = run(nextDueAt).pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logError("[Brick] The outbox could not be read", cause),
          new Date(Date.now() + OUTAGE_SECONDS * 1000),
        ),
      ),
      Effect.flatMap(followUp),
    );
    /** Runs a schedule for a due time. When the database is away, the queue brings it back, less and less often. */
    const fire = (schedule: string, at: Date) =>
      run(fireSchedule(schedule, at)).pipe(
        Effect.catchCause((cause) =>
          Effect.andThen(
            Effect.logError(
              `[Brick] The schedule '${schedule}' could not start`,
              cause,
            ),
            // As long again as it has been away, from half a minute to an hour.
            send(
              { reason: "fire", schedule, at: at.getTime() },
              Math.floor(
                Math.min(
                  Math.max(OUTAGE_SECONDS, (Date.now() - at.getTime()) / 1000),
                  3600,
                ),
              ),
            ),
          ),
        ),
        Effect.andThen(settle),
      );

    if (queue)
      yield* Cloudflare.Queues.consumeQueueMessages<Message>(
        queue,
        // The most retries there are, for a batch whose Worker died: the message is what brings the work back.
        { maxWaitTime: 0, maxRetries: 100, retryDelay: "10 seconds" },
        (messages) =>
          Effect.gen(function* () {
            for (const { body } of yield* Stream.runCollect(messages))
              // Not one that a deploy has removed since.
              if (
                body.reason === "fire" &&
                needs.schedules.some(({ name }) => name === body.schedule)
              )
                yield* fire(body.schedule, new Date(body.at));
            yield* run(drainDue).pipe(logged("The queue's drain failed"));
            yield* settle;
          }),
      );
    for (const { expression, schedules } of triggers)
      yield* Cloudflare.Workers.cron(expression, ({ scheduledTime }) => {
        const at = slotOf(scheduledTime);
        const due = schedules.filter((schedule) => isDue(schedule, at));
        if (!due.length) return Effect.void;
        return Effect.andThen(
          // Alchemy swallows a failure and no one redelivers a cron: this finds a run whose Worker died.
          followUp(new Date(Date.now() + CLAIM_MS)).pipe(
            logged("The recover message of a schedule was not sent"),
          ),
          Effect.forEach(due, ({ name }) => fire(name, at), {
            concurrency: "unbounded",
            discard: true,
          }),
        );
      });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (sockets && request.headers.upgrade?.toLowerCase() === "websocket")
          return closeRefused(
            yield* sockets.getByName(CONNECTIONS).fetch(request),
          );
        return yield* Context.get(built!, HttpRouter.HttpRouter).asHttpEffect();
      }) as HttpEffect,
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Hyperdrive.ConnectBinding,
        Cloudflare.Queues.EventSourceLive,
        Cloudflare.Queues.WriteQueueBinding,
        Cloudflare.R2.PresignGetObjectToken,
        Cloudflare.R2.ReadWriteBucketBinding,
        Cloudflare.Workers.CronEventSourceLive,
      ),
    ),
  );
  return Cloudflare.Worker(
    id,
    {
      main,
      compatibility: { flags: ["nodejs_compat"] },
      ...(placement && { placement }),
    },
    program as Effect.Effect<{ fetch: HttpEffect }>,
  );
}
