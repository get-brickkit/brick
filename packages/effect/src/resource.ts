import { getTableColumns, type Column } from "drizzle-orm";
import { installPlugin } from "./plugin";
import type { ResourcePlugin, ResourcePluginAPI } from "./plugin-types";
import type { Service } from "./service";

/** The declaration of a resource: a table and its entity. */
export interface ResourceConfig<TTable = any> {
  /** Its route segment: `/api/<service>/<name>`, and the prefix of the actions plugins add (`<name>.list`). */
  name: string;
  table: TTable;
  /** The id column (default: the table's single primary key). */
  id?: Column;
}

/** The part of a `ResourceConfig` the resource's type depends on. */
export type ResourceTypeOptions = Pick<ResourceConfig, "name" | "id">;

type PrimaryColumn<T> = T extends { _: { columns: infer C } }
  ? {
      [K in keyof C]: C[K] extends { _: { isPrimaryKey: true } } ? C[K] : never;
    }[keyof C]
  : Column;
export type ResourceIdentity<T, O> = O & {
  id: O extends { id: infer I extends Column } ? I : PrimaryColumn<T>;
};

/**
 * A plugin host over a table. It has no actions of its own: a plugin such as
 * `crud` adds them, and the API it returns.
 */
export interface Resource<TTable = any, TCtx = any, TOptions = {}> {
  /** Installs a plugin on the resource. It returns the resource, with the API the plugin contributed. */
  use<P extends ResourcePlugin<Service<any, TCtx, any>, this, any>>(
    plugin: P,
  ): this & ResourcePluginAPI<P, TTable, TCtx, this>;
  readonly name: string;
  readonly serviceName: string;
  readonly table: TTable;
  readonly id: TOptions extends { id: infer I extends Column } ? I : Column;
  readonly idField: string;
  readonly config: ResourceConfig<TTable> & TOptions;
}

/** Any resource, whatever its table. */
export type AnyResource = Resource<any, any, any>;

function primaryColumn(table: unknown): [string, Column] | undefined {
  const primary = Object.entries(
    getTableColumns(table as Parameters<typeof getTableColumns>[0]),
  ).filter(([, column]) => column.primary);
  return primary.length === 1 ? primary[0] : undefined;
}

/** Declares a resource on `service`, which is what `service.resource` does. */
export function defineResource<
  TTable = any,
  TCtx = any,
  const O extends ResourceTypeOptions = ResourceTypeOptions,
>(
  service: Service<string, any, any>,
  config: ResourceConfig<TTable> & O,
): Resource<TTable, TCtx, ResourceIdentity<TTable, O>> {
  const columns = getTableColumns(
    config.table as Parameters<typeof getTableColumns>[0],
  );
  const id: Column | undefined = config.id ?? primaryColumn(config.table)?.[1];
  const entry = Object.entries(columns).find(([, column]) => column === id);
  if (!entry || !id)
    throw new Error(
      `Resource '${config.name}' requires an id column belonging to its table`,
    );
  if (
    !config.name ||
    config.name.includes("/") ||
    ["__proto__", "constructor", "prototype"].includes(config.name)
  )
    throw new Error(`Invalid resource name '${config.name}'`);
  const resource = {
    name: config.name,
    serviceName: service.name,
    table: config.table,
    id,
    idField: entry[0],
    config: Object.freeze({ ...config, id }),
    use: (plugin: ResourcePlugin<any, any, any>) =>
      installPlugin(service, resource as never, plugin),
  };
  return resource as never;
}
