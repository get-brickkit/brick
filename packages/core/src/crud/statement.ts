import { Param, sql, type Column } from "drizzle-orm";
import { Effect } from "effect";

/** Prepared statements kept per database, the oldest dropped past this many. */
const CACHE_LIMIT = 128;

/** What `statements()` hands a call: it binds values and runs the statement. */
export interface Statement {
  /** What the call's shape adds to the cache key: its filters, its cursor. */
  readonly shape: unknown[];
  /**
   * Stands in for a value: a placeholder when the statement is cached, else the
   * value. Give the `column` that stores it, so the value is encoded for it at
   * each run: a bare placeholder is not.
   */
  bind(value: unknown, column?: Column): any;
  /** Runs the statement `build` makes, from the cache when it can be. */
  run(db: any, part: string, build: () => any): Effect.Effect<any[], any, any>;
}

/**
 * Builds one call's statement. When it can be cached, bound values become
 * placeholders, and the statement is prepared once per key: `identity` plus
 * the query part and the shape recorded while building it. As in core, the
 * cache saves building the SQL again, and is kept per database object.
 */
export function statements() {
  const prepared = new WeakMap<object, Map<string, any>>();
  const prepare = (db: any, key: string, build: () => any) => {
    let cache = prepared.get(db);
    if (!cache) {
      cache = new Map();
      prepared.set(db, cache);
    }
    let statement = cache.get(key);
    if (!statement) {
      statement = build().prepare();
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      cache.set(key, statement);
    }
    return statement;
  };
  return (cacheable: boolean, identity: unknown[]): Statement => {
    const params: Record<string, unknown> = {};
    const shape: unknown[] = [];
    let parameter = 0;
    const key = (part: string) => JSON.stringify([...identity, part, shape]);
    return {
      shape,
      bind(value, column) {
        if (!cacheable) return column ? new Param(value, column) : value;
        const name = `p${parameter++}`;
        params[name] = value;
        const placeholder = sql.placeholder(name);
        return column ? new Param(placeholder, column) : placeholder;
      },
      run(db, part, build) {
        return Effect.suspend(() =>
          cacheable ? prepare(db, key(part), build).execute(params) : build(),
        );
      },
    };
  };
}
