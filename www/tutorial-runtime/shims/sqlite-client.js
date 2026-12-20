// Stands in for @effect/sql-sqlite-bun/SqliteClient: db.ts calls layer({ filename, disableWAL }).
// shortcut: always in-memory; a persistent tutorial DB would use the OPFS worker layer.
import * as Wasm from "@effect/sql-sqlite-wasm/SqliteClient";

export const SqliteClient = Wasm.SqliteClient;
export const layer = () => Wasm.layerMemory({});
