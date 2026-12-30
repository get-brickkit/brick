// Every kind of definition, with every option that limits access: it is refused, or it changes what callers get.
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";
import { webhook } from "../../webhooks/src";
import * as Brick from "../src";
import { IGNORED, type AccessOption } from "../src/guard";
import { memory } from "../src/storage";
import { track } from "./helpers";
import { rawSocket, socket } from "../../sockets/src";

type Kind = keyof typeof IGNORED;
/** Options to add to a definition. `any`: an app that the compiler does not check. */
type Extra = Record<string, any>;

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  // A column may have the name of an option.
  guard: text("guard").notNull(),
});
const lines = sqliteTable("lines", {
  id: text("id").primaryKey(),
  noteId: text("note_id").notNull(),
});
class Actor extends Context.Service<Actor, string>()("test/Actor") {}
const Signed = Brick.Middleware({
  provides: Actor,
  resolve: ({ request }) => {
    const user = request.headers.get("x-user");
    return user
      ? Effect.succeed(user)
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
});
const refuse = () => Effect.fail(new Brick.Forbidden({ message: "No" }));
const Refusing = Brick.Middleware({ provides: Actor, resolve: refuse });
const allow = () => Effect.void;
const everyRow = () => Effect.succeed(undefined);
const noRow = () => Effect.succeed(sql`0`);

/** A value for each option that a caller notices when the option is read. */
const VALUES: Record<AccessOption, unknown> = {
  guard: refuse,
  access: { guard: refuse },
  scope: noRow,
  middleware: [Refusing],
  rateLimit: { per: () => "all", max: 1, windowMs: 60_000 },
  public: true,
};

type Make = (config: Extra) => Extra;
const spread =
  (extra: Extra): Make =>
  (config) => ({ ...config, ...extra });
/** As an instance of a class holds its methods: on the prototype, not enumerable. */
const inherited =
  (extra: Extra): Make =>
  (config) => {
    const prototype = Object.defineProperties(
      {},
      Object.fromEntries(
        Object.entries(extra).map(([key, value]) => [key, { value }]),
      ),
    );
    const made = Object.create(prototype);
    for (const key of Object.keys(config))
      if (!(key in extra)) made[key] = config[key];
    return made;
  };

interface Parts {
  readonly service: any;
  /** The options of `Brick.App`. */
  app: Extra;
}
interface Fixture {
  /** Declares one definition of the kind. `make` adds the options under test to its config. */
  readonly declare: (parts: Parts, make: Make) => void;
  readonly path: string;
  /** `POST` unless set. */
  readonly method?: "GET" | "POST";
  /** Values for the options that take another one here. */
  readonly values?: Partial<Record<AccessOption, unknown>>;
}

const run = { execute: () => Effect.succeed("ran") };
const ROUTE = { name: "it", path: "/it", method: "POST", ...run };
const plugin = (setup: (routes: any) => void) =>
  Brick.Plugin({
    name: "@test/routes",
    service: ({ routes }) => setup(routes),
  })();
const crud = ({ service }: Parts, make: Make) =>
  Brick.crud(
    service,
    make({
      name: "note",
      table: notes,
      access: { guard: allow },
      fields: { id: { read: true, create: true }, guard: { read: true } },
    }) as any,
  );
const note = ({ service }: Parts) =>
  service.resource({ name: "note", table: notes });
const action = ({ service }: Parts) => service.action({ name: "it", ...run });

const dir = mkdtempSync(join(tmpdir(), "ignored-options-"));
afterAll(() => rmSync(dir, { recursive: true }));
writeFileSync(join(dir, "page.html"), "page");

const FIXTURES: Record<Kind, Fixture> = {
  pages: {
    declare: ({ app }, make) => {
      app.static = make({ dir });
    },
    path: "/page.html",
    method: "GET",
  },
  app: {
    declare: (parts, make) => {
      action(parts);
      parts.app = make(parts.app);
    },
    path: "/api/main/it",
  },
  service: {
    declare: ({ app }, make) => {
      const service = Brick.Service(
        "own",
        make({ middleware: [Signed] }) as any,
      );
      service.action({ name: "it", ...run } as never);
      app.services.push(service);
    },
    path: "/api/own/it",
  },
  resource: {
    declare: ({ service }, make) =>
      service
        .resource(make({ name: "note", table: notes }))
        .action({ name: "it", ...run }),
    path: "/api/main/note/it",
  },
  child: {
    declare: ({ service }, make) =>
      service
        .resource({
          name: "note",
          table: notes,
          children: { lines: make({ table: lines, parent: lines.noteId }) },
        })
        .command("it", {
          access: { scope: everyRow },
          load: { children: ["lines"] },
          decide: () => ({}),
        }),
    path: "/api/main/note/n1/it",
  },
  crud: { declare: crud, path: "/api/main/note/query" },
  crudAccess: {
    declare: (parts, make) =>
      crud(parts, spread({ access: make({ guard: allow }) })),
    path: "/api/main/note/query",
  },
  crudField: {
    declare: (parts, make) =>
      crud(parts, spread({ fields: { id: make({ read: true }) } })),
    path: "/api/main/note/query",
  },
  crudOperation: {
    declare: (parts, make) =>
      crud(parts, spread({ operations: { list: make({}) } })),
    path: "/api/main/note/query",
  },
  crudRoute: {
    declare: (parts, make) =>
      crud(parts, spread({ routes: { list: make({}) } })),
    path: "/api/main/note/query",
    values: { scope: "app" },
  },
  action: {
    declare: ({ service }, make) =>
      service.action(make({ name: "it", ...run })),
    path: "/api/main/it",
  },
  tool: {
    declare: ({ service }, make) =>
      service.tool(make({ name: "it", description: "It", http: true, ...run })),
    path: "/api/main/it",
  },
  pluginAction: {
    declare: ({ service }, make) =>
      service.use(plugin((routes) => routes.action(make(ROUTE)))),
    path: "/api/main/it",
    values: { scope: "app" },
  },
  recordAction: {
    declare: (parts, make) =>
      note(parts).action(
        make({
          name: "it",
          record: true,
          access: { scope: everyRow },
          ...run,
        }),
      ),
    path: "/api/main/note/n1/it",
    values: { access: { scope: noRow } },
  },
  command: {
    declare: (parts, make) =>
      note(parts).command(
        "it",
        make({ access: { scope: everyRow }, decide: () => ({}) }),
      ),
    path: "/api/main/note/n1/it",
    values: { access: { scope: noRow } },
  },
  recordAccess: {
    declare: (parts, make) =>
      note(parts).command("it", {
        access: make({ scope: everyRow }),
        decide: () => ({}),
      }),
    path: "/api/main/note/n1/it",
  },
  socket: {
    declare: ({ service }, make) =>
      socket(
        service,
        make({ name: "it", input: {}, output: {}, handlers: {} }) as never,
      ),
    path: "ws:/api/main/it",
  },
  rawSocket: {
    declare: ({ service }, make) =>
      rawSocket(service, make({ name: "it", message: allow }) as never),
    path: "ws:/api/main/it",
  },
  webhook: {
    declare: ({ service }, make) =>
      webhook(
        service,
        make({
          name: "it",
          verify: () => Effect.succeed(true),
          input: Schema.Struct({}),
          replay: false,
          ...run,
        }) as any,
      ),
    path: "/api/main/it",
  },
  endpoint: {
    declare: ({ app }, make) => {
      app.endpoints = [
        make({
          method: "POST",
          path: "/it",
          handler: () => Effect.succeed("ran"),
        }),
      ];
    },
    path: "/it",
  },
  pluginEndpoint: {
    declare: ({ service }, make) =>
      service.use(
        plugin((routes) =>
          routes.endpoint(
            make({
              name: "it",
              path: "/it",
              method: "POST",
              handler: () => Effect.succeed("ran"),
            }),
          ),
        ),
      ),
    path: "/api/main/it",
    values: { scope: "app" },
  },
  plugin: {
    declare: ({ service }, make) =>
      service.use(
        Brick.Plugin(
          make({
            name: "@test/routes",
            service: ({ routes }: any) => routes.action(ROUTE),
          }) as any,
        )(),
      ),
    path: "/api/main/it",
  },
  pluginRoute: {
    declare: ({ service }, make) =>
      service.use(
        Brick.ServicePlugin({
          name: "@test/routes",
          routes: { it: make({}) },
          setup: ({ routes }: any) => routes.action(ROUTE),
        } as any),
      ),
    path: "/api/main/it",
    values: { scope: "app" },
  },
  middleware: {
    declare: ({ app }, make) => {
      const middleware: any = Brick.Middleware(
        make({
          provides: Actor,
          resolve: ({ request }: any) => Signed.resolve(request),
        }) as any,
      );
      const service = Brick.Service("own", { middleware: [middleware] });
      service.action({ name: "it", ...run } as never);
      app.services.push(service);
    },
    path: "/api/own/it",
  },
  mcp: {
    declare: (parts, make) => {
      action(parts);
      Brick.createMcpHandler(
        make({
          registry: Brick.createMcpRegistry({ services: [parts.service] }),
          serverInfo: { name: "it", version: "1" },
        }) as any,
      );
    },
    path: "/api/main/it",
  },
};

const opens = (url: string, headers: Record<string, string>) =>
  new Promise<string>((resolve) => {
    const socket = new WebSocket(url, {
      headers,
      protocols: ["brick.v1"],
    } as never);
    socket.onopen = () => {
      socket.close();
      resolve("open");
    };
    socket.onerror = () => resolve("refused");
  });

/** What an anonymous caller gets, then a signed-in one, twice. */
async function answers(
  { declare, path, method = "POST" }: Fixture,
  extra: Extra,
  make = spread(extra),
) {
  const handle = Brick.Database("notes", {
    tables: { notes, lines },
    sqlite: ":memory:",
  });
  const service = Brick.Service("main", {
    database: handle,
    middleware: [Signed],
  });
  const parts: Parts = {
    service,
    app: {
      services: [service],
      layer: Layer.effectDiscard(
        Effect.gen(function* () {
          const db: any = yield* handle.Database;
          yield* Brick.syncSchema([notes, lines], db);
          yield* db.insert(notes).values({ id: "n1", guard: "g" });
        }),
      ).pipe(Layer.provide(handle.layer)),
      storage: Brick.Storage({ driver: memory() }),
      requestLogging: false,
      docs: false,
    },
  };
  declare(parts, make);
  const app = track(Brick.App(parts.app as any));
  const { port } = app.listen(0);
  const got: string[] = [];
  const ada: Record<string, string> = { "x-user": "ada" };
  for (const headers of [{}, ada, ada]) {
    if (path.startsWith("ws:")) {
      got.push(await opens(`ws://localhost:${port}${path.slice(3)}`, headers));
      continue;
    }
    const response = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(method === "POST" && { body: "{}" }),
    });
    got.push(
      `${response.status} ${response.ok ? await response.text() : ""}`.trim(),
    );
  }
  return got;
}

/** Runs `call`, and returns what it warned of `public`. */
async function warnings(call: () => Promise<unknown>) {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await call();
    return warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("`public` is ignored here."));
  } finally {
    warn.mockRestore();
  }
}
const isOpen = (answer: string) => /^200|^open/.test(answer);

/** What Brick reads from a copy of the config's own keys. */
const LOST = [
  "recordAction.guard",
  "recordAction.rateLimit",
  "pluginAction.guard",
  "pluginAction.rateLimit",
  "webhook.rateLimit",
];

describe.each(Object.keys(FIXTURES) as Kind[])("%s", (kind) => {
  const fixture = FIXTURES[kind];
  const plainAnswers = () => answers(fixture, {});
  const ignored = Object.keys(IGNORED[kind]).filter(
    (key) => key !== "public" && !(kind === "webhook" && key === "guard"),
  );

  it("serves a signed-in caller, whatever other key it holds", async () => {
    const got = await plainAnswers();
    expect(isOpen(got[1]!)).toBe(true);
    for (const off of [undefined, null, false, []])
      expect(
        await answers(fixture, {
          team: "a",
          ...Object.fromEntries(ignored.map((key) => [key, off])),
        }),
      ).toEqual(got);
  });

  it.each(Object.keys(VALUES) as AccessOption[])(
    "reads %s, or does not ignore it in silence",
    async (option) => {
      const extra = { [option]: fixture.values?.[option] ?? VALUES[option] };
      if (!(option in IGNORED[kind]))
        expect(await answers(fixture, extra)).not.toEqual(await plainAnswers());
      else if (option === "public") {
        // Ignored, it opens nothing: a warning, once, and the app serves as before.
        let got: string[] = [];
        const call = async () => (got = await answers(fixture, extra));
        expect(await warnings(call)).toHaveLength(1);
        expect(got).toEqual(await plainAnswers());
        expect(await warnings(call)).toEqual([]);
      } else
        await expect(answers(fixture, extra)).rejects.toThrow(
          `\`${option}\` would be ignored here. `,
        );
    },
  );

  // What a class holds is on its prototype, where a copy of the own keys does not see it.
  it("reads, or refuses, what comes from a class", async () => {
    for (const option of Object.keys(VALUES) as AccessOption[]) {
      // The scope of a route only moves it.
      if (option === "public" || fixture.values?.[option] === "app") continue;
      const extra = {
        [option]: fixture.values?.[option] ?? VALUES[option],
      };
      const [own, fromClass] = await Promise.allSettled([
        answers(fixture, extra),
        answers(fixture, extra, inherited(extra)),
      ]);
      if (
        fromClass.status === "rejected" &&
        LOST.some((lost) => lost === `${kind}.${option}`)
      )
        expect(fromClass.reason.message).toContain(
          `\`${option}\` comes from a class or a prototype, and would be lost here. Pass a plain object that holds \`${option}\` itself.`,
        );
      else expect(fromClass).toEqual(own);
    }
  });
});

describe("public, where it is ignored", () => {
  const { webhook, endpoint, app, crud: crudKind } = FIXTURES;
  it("false refuses an endpoint that nothing protects, and warns on a webhook", async () => {
    await expect(answers(endpoint, { public: false })).rejects.toThrow(
      "Endpoint 'POST /it': `public: false` would be ignored here, and anyone may call it. List the `middleware` that checks the caller: middleware: [Authenticated].",
    );
    await expect(
      answers(endpoint, { public: false, middleware: [] }),
    ).rejects.toThrow("anyone may call it");
    expect(
      await answers(endpoint, { public: false, middleware: [Signed] }),
    ).toEqual(["401", "200 ran", "200 ran"]);
    expect(
      await warnings(() => answers(webhook, { name: "it2", public: false })),
    ).toHaveLength(1);
  });

  it("false passes elsewhere, and a folder of Brick.App is not one", async () => {
    expect(
      await warnings(async () => {
        await answers(crudKind, { public: false });
        await answers(app, { public: false });
        await answers(app, { public: "./public" });
      }),
    ).toEqual([]);
  });
});

const closed = { guard: refuse };
const limited = { rateLimit: VALUES.rateLimit };
/** Everything the messages say to write instead, and where. */
const INSTEAD: [kind: Kind, written: Extra][] = [
  ["crud", { access: closed }],
  ["crud", { access: { guard: allow, scope: noRow } }],
  ["crud", limited],
  ["crud", { rateLimit: { list: VALUES.rateLimit } }],
  ["crudAccess", closed],
  ["action", closed],
  ["action", limited],
  ["tool", closed],
  ["tool", limited],
  ["service", { middleware: [Refusing] }],
  ["recordAction", closed],
  ["recordAction", { access: { scope: noRow } }],
  ["recordAccess", { scope: noRow }],
  ["command", closed],
  ["command", limited],
  ["socket", closed],
  ["rawSocket", closed],
  ["endpoint", { middleware: [Refusing] }],
  ["endpoint", limited],
  ["pluginEndpoint", { handler: refuse }],
  ["pluginAction", closed],
  ["pluginAction", limited],
];
it.each(INSTEAD)("%s: what a message says closes it", async (kind, written) => {
  const before = await answers(FIXTURES[kind], {});
  const after = await answers(FIXTURES[kind], written);
  expect(after).not.toEqual(before);
  after.forEach((answer, index) => {
    if (isOpen(answer)) expect(isOpen(before[index]!)).toBe(true);
  });
});

it("no message about public says to write it anywhere", () => {
  for (const texts of Object.values(IGNORED))
    if ("public" in texts) expect(texts.public).toStartWith("Remove it");
});

it("crud refuses what access holds for one operation, and how to close it closes it", async () => {
  for (const list of [refuse, { guard: refuse }, false, ["admin"], "public"])
    await expect(
      answers(FIXTURES.crud, { access: { guard: allow, list } }),
    ).rejects.toThrow(
      "CRUD resource 'note' in service 'main', in `access`: `list` would be ignored here. `access` has one `guard` for all operations: refuse the caller there when `operation` is \"list\". To close it to everyone, write operations: { list: false } beside `access`.",
    );
  const [, inGuard] = await answers(FIXTURES.crud, {
    access: {
      guard: ({ operation }: { operation: string }) =>
        operation === "list" ? refuse() : allow(),
    },
  });
  expect(inGuard).toBe("403");
  const [, off] = await answers(FIXTURES.crud, { operations: { list: false } });
  expect(off).toBe("404");
});

it("a class with methods of its own names starts, and is read as before", async () => {
  class Policy {
    guard() {
      return allow();
    }
    get() {}
    count() {}
  }
  class Hooks {
    note = "x";
    helper() {}
  }
  class Routes {
    find() {}
    get list() {
      return { path: "/search" };
    }
  }
  const before = await answers(FIXTURES.crud, {});
  for (const extra of [
    { access: new Policy() },
    { hooks: new Hooks() },
    { routes: new Routes() },
    { access: { guard: allow, list: undefined, get: null } },
  ])
    expect(await answers(FIXTURES.crud, extra)).toEqual(before);
});

it("refuses what checks a call when a class holds it and it would be lost", async () => {
  const need = Schema.Struct({ need: Schema.String });
  const values = {
    dashboard: true,
    output: Schema.Struct({}),
    checkInput: () => [{ path: "", message: "No" }],
    input: need,
  };
  for (const kind of [
    "resourceAction",
    "recordAction",
    "pluginAction",
    "webhook",
  ] as const)
    for (const [option, value] of Object.entries(values)) {
      if (kind === "webhook" && option !== "input") continue;
      const fixture =
        kind === "resourceAction"
          ? {
              ...FIXTURES.resource,
              declare: (parts: Parts, make: Make) =>
                note(parts).action(make({ name: "it", ...run })),
            }
          : FIXTURES[kind];
      const extra = { [option]: value };
      const fromClass = answers(fixture, extra, inherited(extra));
      // A resource reads `input` from the config itself, so nothing is lost.
      if (option === "input" && kind.startsWith("re"))
        expect((await fromClass)[1]).toBe("400");
      else
        await expect(fromClass).rejects.toThrow(
          `\`${option}\` comes from a class or a prototype, and would be lost here.`,
        );
    }
});

it("refuses a hook or a switched off route that a class holds", async () => {
  class Hooks {
    beforeCreate() {
      return refuse();
    }
  }
  class Routes {
    get list() {
      return false;
    }
  }
  const lost = "comes from a class or a prototype, and would be lost here.";
  await expect(answers(FIXTURES.crud, { hooks: new Hooks() })).rejects.toThrow(
    `in \`hooks\`: \`beforeCreate\` ${lost}`,
  );
  await expect(
    answers(FIXTURES.crud, { routes: new Routes() }),
  ).rejects.toThrow(`\`list\` ${lost}`);
  expect(() =>
    Brick.ServicePlugin({
      name: "@test/routes",
      routes: new Routes() as any,
      setup: () => {},
    }),
  ).toThrow(`\`list\` ${lost}`);
});

it("refuses authorize everywhere, and guard on a webhook, whatever the value", async () => {
  for (const fixture of Object.values(FIXTURES))
    for (const authorize of [refuse, false])
      await expect(answers(fixture, { authorize })).rejects.toThrow(
        "`authorize` would be ignored here. `authorize` is gone: use `guard`",
      );
  await expect(answers(FIXTURES.webhook, { guard: false })).rejects.toThrow(
    "`guard` would be ignored here.",
  );
});

it("refuses a guard of reference, which anyone may open", async () => {
  await expect(
    answers(FIXTURES.app, { reference: { path: "/ref", guard: refuse } }),
  ).rejects.toThrow("Brick.App() 'reference': `guard` would be ignored here.");
});

it("loadRecord refuses an access that holds a guard", async () => {
  const handle = Brick.Database("notes", {
    tables: { notes },
    sqlite: ":memory:",
  });
  const resource = Brick.Service("main", { database: handle }).resource({
    name: "note",
    table: notes,
  });
  const access: any = { scope: () => Effect.succeed(eq(notes.id, "n1")) };
  await expect(
    Effect.runPromise(
      Brick.loadRecord(resource, {
        id: "n1",
        ctx: {},
        access: { ...access, guard: refuse },
      }) as Effect.Effect<unknown>,
    ),
  ).rejects.toThrow(
    "loadRecord on resource 'note', in `access`: `guard` would be ignored here. Put `guard` beside `access`, not inside it.",
  );
});
