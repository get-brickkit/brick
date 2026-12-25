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
const drizzle = await import(fromExample("drizzle-orm"));

const mod = await import(pathToFileURL(resolve(entry)).href);

const app = mod.default;
if (!core.isBrickApp(app))
  throw new Error(`${entry}: export the app as default`);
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
      return {
        name: table ? drizzle.getTableName(table) : name,
        columns: table ? Object.keys(drizzle.getTableColumns(table)).length : 0,
      };
    }),
    events: eventNames,
    sockets: (service.sockets ?? []).map((s: any) => ({ name: s.name })),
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
          }))
        : [],
    actions: service.actions.map((a: any) => ({
      name: a.name,
      method: a.method,
      resource: a.resource,
      emits: a.emits,
    })),
  };
});

console.log(JSON.stringify({ services }));
process.exit(0);
