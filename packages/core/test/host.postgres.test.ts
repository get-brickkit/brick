import { describe } from "bun:test";
import * as Brick from "../src";
import { hostSuite } from "./host-suite";
import { requireDatabase, useDatabase } from "./postgres";

const url = requireDatabase("host.postgres");
useDatabase();

describe.skipIf(!url)("a host's queue and cron, on Postgres", () =>
  hostSuite(
    "postgres",
    (tables) =>
      Brick.Database("host", { postgres: url!, tables, max: 20 }) as never,
  ),
);
