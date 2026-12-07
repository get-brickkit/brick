import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  Sensitive,
  crud,
  crudEventName,
  crudEventSource,
  defineDatabase,
  defineEvents,
  defineListener,
  defineService,
  emitEvent,
  isCrudEvent,
  defineMiddleware,
  outboxTable,
  Unauthorized,
  type AnyMiddleware,
  type EventDelivery,
} from "../src";
import type { AnySchema } from "../src/action";
import { createEvents } from "../src/events/hub";
import { OUTBOX_DDL } from "./events-helpers";

const people = sqliteTable("people", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  email: text("email"),
  owner: text("owner"),
  secret: text("secret"),
});
const outbox = outboxTable("sqlite");

const runtimes: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

let serial = 0;

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
/** Resolves the caller from the `x-user` header. */
const Signed = defineMiddleware({
  provides: Actor,
  error: Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("x-user");
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
});

interface FixtureOptions {
  middleware?: readonly AnyMiddleware[];
  crud?: Record<string, unknown>;
  on?: string[];
  /** `false`: the app has no `events`. */
  events?: boolean;
  /** `false`: the database holds no outbox table. */
  outbox?: boolean;
  catalog?: Record<string, AnySchema>;
}

function fixture(options: FixtureOptions = {}) {
  const database = defineDatabase({
    tables: options.outbox === false ? { people } : { people, outbox },
    sqlite: ":memory:",
  });
  const service = defineService(`crud_events_${++serial}`, {
    database,
    ...(options.middleware ? { middleware: options.middleware } : {}),
    ...(options.catalog ? { events: options.catalog } : {}),
  });
  const resource: any = crud(service, {
    name: "person",
    table: people,
    id: people.id,
    access: "public",
    fields: {
      id: { read: true, filter: ["eq"] },
      name: { read: true, create: true, update: true },
      email: { read: true, create: true, update: true },
      owner: { read: true, create: true, update: true },
      secret: { create: true, update: true },
    },
    ...options.crud,
  } as any);
  const seen: EventDelivery[] = [];
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db: any) =>
      Effect.andThen(
        db.run(
          sql`create table people (id integer primary key autoincrement, name text not null unique, email text, owner text, secret text)`,
        ),
        options.outbox === false ? Effect.void : db.run(OUTBOX_DDL),
      ),
    ),
  ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
  const base = Layer.merge(database.layer, migrate);
  const events =
    options.events === false
      ? undefined
      : createEvents(
          {
            listeners: [
              defineListener({
                name: "recorder",
                on: options.on ?? ["person.*"],
                run: (delivery) => Effect.sync(() => void seen.push(delivery)),
              }),
            ],
            dispatch: { timer: false },
          },
          [service],
        );
  const runtime = ManagedRuntime.make(
    events ? events.layer.pipe(Layer.provideMerge(base)) : base,
  );
  runtimes.push(runtime);
  const run = <A, E>(effect: Effect.Effect<A, E, any>): Promise<A> =>
    runtime.runPromise(effect as Effect.Effect<A, E, never>);
  const hub = events?.bind(runtime);
  const rows = (): Promise<any[]> =>
    run(
      Effect.flatMap(database.Database, (db: any) => db.select().from(outbox)),
    );
  const people_ = (): Promise<any[]> =>
    run(
      Effect.flatMap(database.Database, (db: any) => db.select().from(people)),
    );
  return { service, resource, run, hub, seen, rows, people: people_, database };
}

describe("sensitive fields", () => {
  const SECRET = "hunter2-sensitive-value";
  const fields = (secret: {
    read?: boolean;
    create?: boolean;
    update?: boolean;
    filter?: readonly "startsWith"[];
    sort?: boolean;
  }) => ({
    id: { read: true, filter: ["eq"] as const },
    name: { read: true, create: true, update: true },
    secret: { ...secret, schema: Sensitive(Schema.String) },
  });

  it("refuses a sensitive field that reads would return", () => {
    expect(() =>
      fixture({ crud: { fields: fields({ read: true, create: true }) } }),
    ).toThrow(
      /CRUD field 'secret' on 'person' in service 'crud_events_\d+' is Sensitive and cannot have `read: true`/,
    );
  });

  it("refuses a sensitive derived field, which has no `read` to drop", () => {
    expect(() =>
      fixture({
        crud: {
          fields: {
            id: { read: true, filter: ["eq"] },
            name: { read: true, create: true },
            token: {
              read: true,
              schema: Sensitive(Schema.String),
              resolve: ({ rows }: any) => Effect.succeed(rows.map(() => "x")),
            },
          },
        },
      }),
    ).toThrow(
      /Derived CRUD field 'token' on 'person' in service 'crud_events_\d+' cannot be Sensitive/,
    );
  });

  it("refuses a filter or a sort on a sensitive field, which would reveal it through counts", () => {
    expect(() =>
      fixture({
        crud: { fields: fields({ create: true, filter: ["startsWith"] }) },
      }),
    ).toThrow("is Sensitive and cannot have `filter`");
    expect(() =>
      fixture({ crud: { fields: fields({ create: true, sort: true }) } }),
    ).toThrow("is Sensitive and cannot have `sort`");
  });

  it("writes a sensitive field without reading or emitting it", async () => {
    const { resource, run, hub, seen, rows, people } = fixture({
      crud: { fields: fields({ create: true, update: true }) },
    });
    const created = await run(
      resource.create.run({ name: "Ada", secret: SECRET }),
    );
    expect(created).toEqual({ id: 1, name: "Ada" });
    expect(await run(resource.get.run({ id: 1 }))).toEqual({
      id: 1,
      name: "Ada",
    });
    expect(JSON.stringify(await rows())).not.toContain(SECRET);
    // The write did store it.
    expect((await people())[0]!.secret).toBe(SECRET);
    await hub!.drain();
    expect(seen[0]!.payload).toEqual({ id: 1, row: { id: 1, name: "Ada" } });
  });
});

describe("generated writes emit events", () => {
  it("emits person.create with the readable fields only", async () => {
    const { resource, run, hub, seen, rows } = fixture();
    const created = await run(
      resource.create.run(
        {
          name: "Ada",
          email: "ada@example.com",
          owner: "u1",
          secret: "hunter2",
        },
        { traceId: "tr_create" },
      ),
    );
    expect(created).toEqual({
      id: 1,
      name: "Ada",
      email: "ada@example.com",
      owner: "u1",
    });
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      name: "person.create",
      traceId: "tr_create",
      status: "pending",
    });
    expect(JSON.stringify((await rows())[0].payload)).not.toContain("hunter2");

    await hub!.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      name: "person.create",
      payload: {
        id: 1,
        row: { id: 1, name: "Ada", email: "ada@example.com", owner: "u1" },
      },
      source: expect.stringMatching(/^crud_events_\d+\.person$/),
      traceId: "tr_create",
      listener: "recorder",
    });
  });

  it("emits person.update with the row before and after", async () => {
    const { resource, run, hub, seen } = fixture();
    await run(resource.create.run({ name: "Ada", email: "old@example.com" }));
    await hub!.drain();
    seen.length = 0;

    const updated = await run(
      resource.update.run({ id: 1, data: { email: "new@example.com" } }),
    );
    expect(updated).toMatchObject({ id: 1, email: "new@example.com" });
    await hub!.drain();

    expect(seen).toHaveLength(1);
    expect(seen[0]!.name).toBe("person.update");
    expect(seen[0]!.payload).toEqual({
      id: 1,
      before: { id: 1, name: "Ada", email: "old@example.com", owner: null },
      after: { id: 1, name: "Ada", email: "new@example.com", owner: null },
    });
  });

  it("keeps before and after right across repeated updates", async () => {
    const { resource, run, hub, seen } = fixture();
    await run(resource.create.run({ name: "Ada", email: "v0" }));
    for (const version of ["v1", "v2", "v3"])
      await run(resource.update.run({ id: 1, data: { email: version } }));
    await hub!.drain();
    const updates = seen.filter((event) => event.name === "person.update");
    expect(
      updates.map((event) => [
        (event.payload as any).before.email,
        (event.payload as any).after.email,
      ]),
    ).toEqual([
      ["v0", "v1"],
      ["v1", "v2"],
      ["v2", "v3"],
    ]);
  });

  it("emits person.delete with the row that was removed", async () => {
    const { resource, run, hub, seen } = fixture();
    await run(resource.create.run({ name: "Ada", email: "ada@example.com" }));
    await hub!.drain();
    seen.length = 0;

    expect(await run(resource.delete.run({ id: 1 }))).toEqual({
      success: true,
    });
    await hub!.drain();

    expect(seen).toHaveLength(1);
    expect(seen[0]!.name).toBe("person.delete");
    expect(seen[0]!.payload).toEqual({
      id: 1,
      row: { id: 1, name: "Ada", email: "ada@example.com", owner: null },
    });
  });

  it("records one event per item of a bulk write, in the bulk call's transaction", async () => {
    const {
      resource,
      run,
      hub,
      seen,
      rows,
      people: all,
    } = fixture({
      crud: {
        operations: { bulkCreate: true, bulkUpdate: true, bulkDelete: true },
      },
    });
    await run(
      resource.bulkCreate.run({ items: [{ name: "a" }, { name: "b" }] }),
    );
    await run(
      resource.bulkUpdate.run({
        items: [{ id: 1, data: { name: "a2" } }],
      }),
    );
    await run(resource.bulkDelete.run({ ids: [2] }));
    expect((await rows()).map((row) => row.name)).toEqual([
      "person.create",
      "person.create",
      "person.update",
      "person.delete",
    ]);
    // A bulk call that fails on a later item keeps no event of the earlier ones.
    await expect(
      run(
        resource.bulkCreate.run({ items: [{ name: "fresh" }, { name: "a2" }] }),
      ),
    ).rejects.toMatchObject({ _tag: "Conflict" });
    expect(await rows()).toHaveLength(4);
    expect(await all()).toHaveLength(1);
    await hub!.drain();
    expect(seen).toHaveLength(4);
  });
});

describe("what does not emit", () => {
  it("reads emit nothing", async () => {
    const { resource, run, rows } = fixture();
    await run(resource.create.run({ name: "Ada" }));
    const before = (await rows()).length;
    await run(resource.get.run({ id: 1 }));
    await run(resource.list.run({}));
    await run(resource.findOne.run({}));
    await run(resource.count.run({}));
    await run(
      resource.exists.run({ where: { field: "id", op: "eq", value: 1 } }),
    );
    expect(await rows()).toHaveLength(before);
  });

  it("a write that fails records no event and leaves no row", async () => {
    const { resource, run, rows, people: all } = fixture();
    await run(resource.create.run({ name: "Ada" }));
    expect(await rows()).toHaveLength(1);

    await expect(
      run(resource.create.run({ name: "Ada" })),
    ).rejects.toMatchObject({
      _tag: "Conflict",
    });
    expect(await rows()).toHaveLength(1);
    expect(await all()).toHaveLength(1);
  });

  it("a hook that refuses the write records no event", async () => {
    const {
      resource,
      run,
      rows,
      people: all,
    } = fixture({
      crud: {
        hooks: { beforeCreate: () => Effect.die(new Error("not today")) },
      },
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(run(resource.create.run({ name: "Ada" }))).rejects.toThrow();
    } finally {
      log.mockRestore();
    }
    expect(await all()).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("emitEvent in a hook is recorded, delivered and committed with the write", async () => {
    const {
      resource,
      run,
      hub,
      seen,
      rows,
      people: all,
    } = fixture({
      crud: {
        hooks: {
          afterCreate: ({ row }: any) =>
            Effect.gen(function* () {
              yield* emitEvent("person.welcomed", { name: row.name });
              if (row.name === "Bad")
                return yield* Effect.die("after the event");
            }),
        },
      },
    });
    await run(resource.create.run({ name: "Ada" }));
    await hub!.drain();
    expect(seen.map((delivery) => delivery.name).sort()).toEqual([
      "person.create",
      "person.welcomed",
    ]);
    expect(seen.find((d) => d.name === "person.welcomed")?.payload).toEqual({
      name: "Ada",
    });
    // A hook that fails after emitting undoes the write and its event.
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(run(resource.create.run({ name: "Bad" }))).rejects.toThrow();
    } finally {
      log.mockRestore();
    }
    await hub!.drain();
    expect(await rows()).toHaveLength(2);
    expect(await all()).toHaveLength(1);
    expect(seen).toHaveLength(2);
  });

  it("updating or deleting a row that is not there records no event", async () => {
    const { resource, run, rows } = fixture();
    await expect(
      run(resource.update.run({ id: 99, data: { name: "Nobody" } })),
    ).rejects.toMatchObject({ _tag: "NotFound" });
    await expect(run(resource.delete.run({ id: 99 }))).rejects.toMatchObject({
      _tag: "NotFound",
    });
    expect(await rows()).toHaveLength(0);
  });

  it("nothing is recorded for an event no listener wants", async () => {
    const {
      resource,
      run,
      rows,
      people: all,
    } = fixture({ on: ["person.delete"] });
    await run(resource.create.run({ name: "Ada" }));
    await run(resource.update.run({ id: 1, data: { name: "Ada L" } }));
    expect(await all()).toHaveLength(1);
    expect(await rows()).toHaveLength(0);
    await run(resource.delete.run({ id: 1 }));
    expect(await rows()).toHaveLength(1);
  });

  it("a resource can opt out with events: false", async () => {
    const { resource, run, rows } = fixture({ crud: { events: false } });
    await run(resource.create.run({ name: "Ada" }));
    await run(resource.update.run({ id: 1, data: { name: "Ada L" } }));
    await run(resource.delete.run({ id: 1 }));
    expect(await rows()).toHaveLength(0);
  });
});

describe("an app without events", () => {
  it("behaves exactly as before, even with an outbox table in the database", async () => {
    const { resource, run, rows, people: all } = fixture({ events: false });
    const created: any = await run(
      resource.create.run({ name: "Ada", email: "a@x" }),
    );
    await run(resource.update.run({ id: created.id, data: { email: "b@x" } }));
    await run(resource.delete.run({ id: created.id }));
    expect(await all()).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("still writes when events are set but the database has no outbox table", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { resource, run, people: all } = fixture({ outbox: false });
    warn.mockRestore();
    await run(resource.create.run({ name: "Ada" }));
    await run(resource.update.run({ id: 1, data: { name: "Ada L" } }));
    expect(await all()).toHaveLength(1);
  });
});

describe("with row scopes", () => {
  const scoped = () =>
    fixture({
      middleware: [Signed],
      crud: {
        access: {
          guard: () => Effect.void,
          scope: function* ({ operation }: any) {
            if (operation === "create") return undefined;
            const actor = yield* Actor;
            return eq(people.owner, actor.id);
          },
        },
      },
    });
  const as = (id: string) =>
    ({
      request: new Request("http://x", { headers: { "x-user": id } }),
    }) as any;
  const seed = (made: ReturnType<typeof scoped>) =>
    made.run(
      Effect.flatMap(made.database.Database, (db: any) =>
        db.insert(people).values({ name: "Ada", owner: "u1", email: "old" }),
      ),
    );

  it("emits for a row the caller owns, with the before row from inside the scope", async () => {
    const made = scoped();
    await seed(made);
    await made.run(
      made.resource.update.run({ id: 1, data: { email: "new" } }, as("u1")),
    );
    await made.hub!.drain();
    expect(made.seen).toHaveLength(1);
    expect(made.seen[0]!.payload).toMatchObject({
      before: { email: "old", owner: "u1" },
      after: { email: "new", owner: "u1" },
    });
  });

  it("emits nothing when the row is outside the caller's scope", async () => {
    const made = scoped();
    await seed(made);
    await expect(
      made.run(
        made.resource.update.run(
          { id: 1, data: { email: "hijacked" } },
          as("u2"),
        ),
      ),
    ).rejects.toMatchObject({ _tag: "NotFound" });
    await expect(
      made.run(made.resource.delete.run({ id: 1 }, as("u2"))),
    ).rejects.toMatchObject({ _tag: "NotFound" });
    expect((await made.people())[0].email).toBe("old");
    expect(await made.rows()).toHaveLength(0);
  });
});

describe("sequences", () => {
  it("delivers a create, an update and a delete in the order they happened", async () => {
    const { resource, run, hub, seen } = fixture();
    await run(resource.create.run({ name: "Ada" }));
    await run(resource.update.run({ id: 1, data: { name: "Ada L" } }));
    await run(resource.delete.run({ id: 1 }));
    await hub!.drain();
    expect(seen.map((event) => event.name)).toEqual([
      "person.create",
      "person.update",
      "person.delete",
    ]);
    expect(await hub!.counts()).toEqual({
      pending: 0,
      claimed: 0,
      delivered: 3,
      dead: 0,
    });
  });

  it("records every event of many concurrent writes", async () => {
    const { resource, run, rows, people: all } = fixture();
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        run(resource.create.run({ name: `person ${index}` })),
      ),
    );
    expect(await all()).toHaveLength(25);
    expect(await rows()).toHaveLength(25);
    expect(new Set((await rows()).map((row: any) => row.eventId)).size).toBe(
      25,
    );
  });
});

describe("the event catalog of a service", () => {
  const catalog = { shipped: Schema.Struct({ id: Schema.String }) };

  it("offers each declared event as service.events.<name>", () => {
    const { service } = fixture({ catalog });
    expect(service.events.shipped.name).toBe(`${service.name}.shipped`);
    expect(service.hasCatalog).toBe(true);
    const plain = defineService("plain");
    expect(plain.hasCatalog).toBe(false);
    expect(plain.events).toEqual({});
  });

  it("records only declared events, besides the CRUD events of its resources", async () => {
    const { service, resource, run, rows } = fixture({
      catalog,
      on: ["*"],
    });
    const emit = (name: string | any, payload: unknown) =>
      run(emitEvent(name, payload));
    await emit(service.events.shipped, { id: "o1" });
    await emit(`${service.name}.shipped`, { id: "o2" });
    await run(resource.create.run({ name: "Ada" }));
    expect((await rows()).map((row) => row.name)).toEqual([
      `${service.name}.shipped`,
      `${service.name}.shipped`,
      "person.create",
    ]);
    await expect(emit("other.thing", {})).rejects.toThrow(
      new RegExp(
        `Event "other.thing" is not in the event catalog of service "${service.name}" \\(declared: ${service.name}.shipped\\)`,
      ),
    );
    await expect(emit(`${service.name}.shipped`, { id: 1 })).rejects.toThrow(
      `Event "${service.name}.shipped" payload does not match its schema`,
    );
    expect(await rows()).toHaveLength(3);
  });

  it("lets a service without a catalog record any name", async () => {
    const { run, rows } = fixture({ on: ["*"] });
    await run(emitEvent("anything.goes", { a: 1 }));
    expect(await rows()).toHaveLength(1);
  });

  it("refuses a catalog payload that marks a field Sensitive", () => {
    expect(() =>
      defineService("secrets", {
        events: { leaked: Schema.Struct({ token: Sensitive(Schema.String) }) },
      }),
    ).toThrow("payload marks '/token' Sensitive");
  });

  it("keeps defineEvents for events declared away from a service", () => {
    const orders = defineEvents("orders", { shipped: Schema.Struct({}) });
    expect(orders.shipped.name).toBe("orders.shipped");
  });
});

describe("crud event names", () => {
  it("names the event, its source, and tells a CRUD event from another", () => {
    expect(crudEventName("person", "update")).toBe("person.update");
    expect(crudEventSource("people", "person")).toBe("people.person");
    expect(isCrudEvent("person.create", ["person"])).toBe(true);
    expect(isCrudEvent("person.rename", ["person"])).toBe(false);
    expect(isCrudEvent("other.create", ["person"])).toBe(false);
    expect(isCrudEvent("create", ["person"])).toBe(false);
  });
});
