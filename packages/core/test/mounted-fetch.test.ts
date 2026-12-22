import { afterEach, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

const make = (
  name: string,
  storage?: Brick.KeyValueStorage,
  clientIp?: Brick.ClientIp,
) => {
  const service = Brick.Service(name, { storage });
  service.action({
    name: "echo",
    public: true,
    input: Schema.Struct({ text: Schema.String }),
    output: Schema.String,
    rateLimit: storage && { per: "ip", max: 2, windowMs: 60_000 },
    execute: ({ input }) => Effect.succeed(input.text),
  });
  const app = Brick.App({
    services: [service],
    requestLogging: false,
    clientIp,
  });
  return { app, path: `/api/${name}/echo` };
};
const post = (text: string) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text }),
});

it("answers the path, method and body of a request that Bun.serve hands to app.fetch", async () => {
  const { app, path } = make("mounted");
  server = Bun.serve({ port: 0, fetch: app.fetch });
  const answer = await fetch(new URL(path, server.url), post("hi"));
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("hi");
});

it('counts a "per: ip" limit there, by the address that the server knows', async () => {
  const { app, path } = make(
    "limited",
    Brick.Storage({ driver: Brick.memory() }),
  );
  server = Bun.serve({ port: 0, fetch: app.fetch });
  const statuses = [];
  for (let n = 0; n < 3; n++)
    statuses.push((await fetch(new URL(path, server.url), post("hi"))).status);
  expect(statuses).toEqual([200, 200, 429]);
});

it("still takes options beside a Request, as fetch does", async () => {
  const { app, path } = make("options");
  const answer = await app.fetch(
    new Request(`http://localhost${path}`),
    post("options"),
  );
  expect(await answer.text()).toBe("options");
});

it.each([
  ["frozen", Object.freeze],
  ["closed to new properties", Object.preventExtensions],
])("answers and counts a request that is %s", async (name, close) => {
  const { app, path } = make(
    name === "frozen" ? "frozen" : "closed",
    Brick.Storage({ driver: Brick.memory() }),
    () => "10.0.0.1",
  );
  const statuses = [];
  for (let n = 0; n < 3; n++) {
    const request = new Request(`http://localhost${path}`, post("hi"));
    statuses.push((await app.fetch(close(request))).status);
  }
  expect(statuses).toEqual([200, 200, 429]);
});
