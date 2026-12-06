import { Effect } from "effect";
import { handler } from "./handler";
import type {
  PluginInstallOptions,
  PluginInstance,
  PluginManifest,
} from "./define-plugin";
import type { InstalledPlugin } from "./plugin-types";
import { PLUGIN_DEPS } from "./deps";
import type { EventListener } from "./events/types";

export const INTERNALS = Symbol.for("brickkit.effect.plugin.internals");
interface Installation {
  scope: "app" | "service" | "resource";
  service?: string;
  resource?: string;
}
export interface Internals {
  manifest: PluginManifest<any, any, any, any, any, any, any>;
  options: Record<string, unknown>;
  deps: Readonly<Record<string, unknown>>;
  install: PluginInstallOptions;
  /** The absolute path of the plugin's dashboard extension. */
  dashboard?: string;
  installs: Installation[];
  /** When it was first installed, to run `app` parts in install order. */
  order?: number;
}

export function isPluginInstance(value: unknown): value is PluginInstance {
  return (
    typeof value === "object" &&
    value !== null &&
    INTERNALS in (value as object)
  );
}
const internalsOf = (value: unknown): Internals | undefined =>
  isPluginInstance(value)
    ? ((value as unknown as Record<symbol, Internals>)[INTERNALS] ?? undefined)
    : undefined;

/** The deps a plugin was installed with. */
export const pluginDepsOf = (
  value: unknown,
): Readonly<Record<string, unknown>> => internalsOf(value)?.deps ?? {};

type Hook = (context: any) => Effect.Effect<unknown, unknown, any>;

/** What a plugin's app part contributes to a running app. */
export interface PluginLifecycle {
  start: Effect.Effect<void, unknown, any>;
  stop: Effect.Effect<void, unknown, any>;
}

/**
 * What `brick()` does with plugins: install those given in `plugins` on the
 * app, run every plugin's `app` part in install order, and return the
 * lifecycle and middleware they contributed.
 */
export function setupAppPlugins(
  installedOnServices: readonly object[],
  appPlugins: readonly unknown[],
) {
  const instances = new Set<PluginInstance>();
  for (const descriptor of installedOnServices)
    if (isPluginInstance(descriptor)) instances.add(descriptor);
  const ordered = [...instances].sort(
    (a, b) => (internalsOf(a)!.order ?? 0) - (internalsOf(b)!.order ?? 0),
  );
  const onApp = new Set<string>();
  for (const plugin of appPlugins) {
    const internals = internalsOf(plugin);
    if (!internals)
      throw new Error(
        "brick({ plugins }) takes instances from definePlugin(), such as audit()",
      );
    const { manifest } = internals;
    if (!manifest.app || manifest.tables || manifest.events)
      throw new Error(
        `${manifest.name} cannot be installed on the app; ${
          manifest.resource ? "use resource.use()" : "use service.use()"
        }`,
      );
    for (const required of manifest.requires ?? [])
      if (!onApp.has(required))
        throw new Error(
          `${manifest.name} requires ${required}, installed in brick({ plugins }) before it`,
        );
    if (onApp.has(manifest.name))
      throw new Error(`Plugin ${manifest.name} is installed on the app twice`);
    // Its `app` part already runs from the service or resource install; running it again would double every hook.
    const installed = ordered.find(
      (other) => internalsOf(other)!.manifest.name === manifest.name,
    );
    if (installed)
      throw new Error(
        `Plugin ${manifest.name} is already installed with ${internalsOf(
          installed,
        )!
          .installs.map((install) =>
            install.scope === "resource"
              ? `${install.service}.${install.resource}.use()`
              : `${install.service}.use()`,
          )
          .join(
            ", ",
          )}, which runs its app part too; remove it from brick({ plugins })`,
      );
    onApp.add(manifest.name);
    if (!internals.installs.some((item) => item.scope === "app"))
      internals.installs.push({ scope: "app" });
    ordered.push(plugin as PluginInstance);
  }

  const lifecycles: PluginLifecycle[] = [];
  const middleware: Hook[] = [];
  const listeners: EventListener[] = [];
  const listed: InstalledPlugin[] = [];
  for (const plugin of ordered) {
    const { manifest, options, deps, installs, dashboard } =
      internalsOf(plugin)!;
    for (const install of installs)
      listed.push(
        Object.freeze({
          name: manifest.name,
          ...(manifest.brick ? { brick: manifest.brick } : {}),
          ...install,
          ...(dashboard ? { dashboard } : {}),
        }),
      );
    if (!manifest.app) continue;
    const lifecycle = { options, secrets: manifest.secrets ?? {}, deps };
    // A plugin's start and stop pair up, so stop runs only after its start did.
    const own = { start: [] as Hook[], stop: [] as Hook[] };
    manifest.app({
      ...lifecycle,
      // A generator hook runs as `Effect.fn("<plugin>.<hook>")`.
      on(event, hook) {
        if (event !== "start" && event !== "stop")
          throw new Error(`${manifest.name}: on() takes "start" or "stop"`);
        own[event].push(handler(`${manifest.name}.${event}`, hook));
      },
      middleware(hook) {
        middleware.push(handler(`${manifest.name}.middleware`, hook));
      },
      listeners(...items) {
        // `useDeps()` in a plugin's listener, and its workflow, returns the plugin's deps.
        listeners.push(
          ...items.map((listener) => ({ ...listener, [PLUGIN_DEPS]: deps })),
        );
      },
    });
    const run = (hooks: Hook[]) =>
      Effect.forEach(hooks, (hook) => hook(lifecycle), {
        discard: true,
      });
    lifecycles.push({ start: run(own.start), stop: run(own.stop) });
  }
  return {
    lifecycles,
    middleware,
    listeners,
    plugins: listed,
    /** The deps of every plugin installed in the app, for the file storages among them. */
    deps: ordered.map((plugin) => internalsOf(plugin)!.deps),
  };
}

/**
 * Start in install order. Stop what started, in reverse order; a start that
 * fails stops those before it and rethrows.
 */
export function pluginLifecycle(
  lifecycles: readonly PluginLifecycle[],
  run: (effect: Effect.Effect<void, unknown, any>) => Promise<void>,
) {
  let started: Promise<void> | undefined;
  const running: PluginLifecycle[] = [];
  const stopAll = async () => {
    const errors: unknown[] = [];
    for (const item of running.splice(0).reverse())
      try {
        await run(item.stop);
      } catch (error) {
        errors.push(error);
      }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(errors, "Plugins failed to stop");
  };
  return {
    start(): Promise<void> {
      return (started ??= (async () => {
        for (const item of lifecycles) {
          try {
            await run(item.start);
          } catch (error) {
            await stopAll().catch(() => undefined);
            started = undefined;
            throw error;
          }
          running.push(item);
        }
      })());
    },
    async stop(): Promise<void> {
      await started?.catch(() => undefined);
      started = undefined;
      await stopAll();
    },
  };
}
