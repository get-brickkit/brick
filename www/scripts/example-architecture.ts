// Runs inside one example directory (cwd) and prints its architecture as JSON.
// Usage: bun example-architecture.ts <entry>
// The generator runs this in a subprocess so example code never reaches the site.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entry = process.argv[2];
if (!entry) throw new Error("Usage: example-architecture.ts <entry>");

// Use the example's own @brickkit/core, as the example's code does.
const fromExample = (specifier: string) =>
  pathToFileURL(Bun.resolveSync(specifier, process.cwd())).href;
const core = await import(fromExample("@brickkit/core"));
const drizzle = await import(fromExample("drizzle-orm")).catch(() => undefined);

const mod = await import(pathToFileURL(resolve(entry)).href);

// Accept a BrickApp (default or `app`), or a `buildApp()` factory.
async function resolveApp() {
  for (const candidate of [mod.default, mod.app]) {
    if (core.isBrickApp?.(candidate)) return candidate;
  }
  if (typeof mod.buildApp === "function") return await mod.buildApp();
  throw new Error(`${entry}: export a BrickApp or buildApp()`);
}

const app = await resolveApp();
const architecture = app.architecture();

const byName = new Map<string, any>(
  app.definition.services.map((service: any) => [service.name, service]),
);

const described = app.definition.events as
  | { listeners: any[]; schedules?: any[] }
  | undefined;

// A listener's `on` is an event name, a `prefix.*` or `*`.
const listens = (on: string, event: string) =>
  on === "*" ||
  on === event ||
  (on.endsWith("*") && event.startsWith(on.slice(0, -1)));

// Schedules belong to the app, not a service; show them with the first service that has a database.
const scheduleHost = architecture.services.find(
  (s: any) => s.hasDatabase,
)?.name;

const services = architecture.services.map((service: any) => {
  // A service without an event catalog records any event, so its events also
  // come from what its actions say they emit and what listeners ask for.
  const eventNames: string[] = [
    ...new Set<string>([
      ...(service.events ?? []).map((e: any) => e.name),
      ...service.actions.flatMap((a: any) => a.emits ?? []),
      ...(described?.listeners ?? []).flatMap((l: any) =>
        l.on.filter(
          (on: string) =>
            on.startsWith(`${service.name}.`) && !on.includes("*"),
        ),
      ),
    ]),
  ];
  const tables = byName.get(service.name)?.database?.tables as
    | Record<string, any>
    | undefined;
  return {
    name: service.name,
    engine: service.databaseConfig?.engine,
    resources: [
      ...new Set(
        service.actions.flatMap((a: any) => (a.resource ? [a.resource] : [])),
      ),
    ],
    tables: (service.databaseConfig?.tables ?? []).map((name: string) => {
      const table = tables?.[name];
      const columns =
        table && drizzle ? Object.values(drizzle.getTableColumns(table)) : [];
      return {
        name: (table && drizzle?.getTableName(table)) ?? name,
        columns: columns.map((c: any) => ({
          name: c.name,
          type:
            typeof c.getSQLType === "function" ? c.getSQLType() : c.dataType,
          notNull: !!c.notNull,
          primary: !!c.primary,
        })),
      };
    }),
    events: eventNames.map((name) => ({
      name,
      plugin: service.events?.find((e: any) => e.name === name)?.plugin,
    })),
    sockets: (service.sockets ?? []).map((s: any) => ({
      name: s.name,
      path: s.path,
      input: s.input,
      output: s.output,
    })),
    // A listener belongs to the service whose events it listens for; one that
    // matches none (a CRUD event) belongs to the only service of the app.
    listeners: (described?.listeners ?? []).flatMap((l: any) => {
      const on = eventNames.filter((name) =>
        l.on.some((pattern: string) => listens(pattern, name)),
      );
      const owned = on.length > 0 || architecture.services.length === 1;
      return owned ? [{ name: l.name, on, kind: l.kind }] : [];
    }),
    schedules:
      service.name === scheduleHost
        ? (described?.schedules ?? []).map((s: any) => ({
            name: s.name,
            kind: s.kind,
            cron: s.cron,
            every: s.every,
            enabled: s.enabled,
          }))
        : [],
    actions: service.actions.map((a: any) => ({
      name: a.name,
      method: a.method,
      path: a.path,
      plugin: a.plugin,
      resource: a.resource,
      description: a.description,
      accessPolicy: a.accessPolicy,
      hasAuthorize: a.hasAuthorize,
      emits: a.emits,
      tags: a.tags,
    })),
  };
});

console.log(JSON.stringify({ prefix: app.definition.prefix, services }));
process.exit(0);
