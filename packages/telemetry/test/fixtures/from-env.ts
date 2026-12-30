// One request of an app with `telemetry()`, then a stop, which sends what the exporter holds. The variables say where
// to, or `ONLY_URL` does.
import { Effect } from "effect";
import * as Brick from "../../../core/src";
import { telemetry } from "../../src";

const users = Brick.Service("users");
users.action({
  name: "getUser",
  method: "GET",
  execute: () => Effect.succeed("u"),
});
const app = Brick.App({
  services: [users],
  requestLogging: false,
  use: [
    telemetry({
      otlp: process.env.ONLY_URL ? { url: process.env.ONLY_URL } : true,
    }),
  ],
});
const response = await app.fetch(
  new Request("http://localhost/api/users/get-user"),
);
await app.stop();
process.exit(response.status === 200 ? 0 : 1);
