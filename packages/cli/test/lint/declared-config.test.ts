import { expect, it } from "bun:test";
import { lintCases } from "./helpers";

// Each case is an app in one file, as `brick lint` bundles it. LISTED is a variable that Brick checks.
const IMPORTS = `import * as Brick from "@brickkit/core";
import { Config, Context, Effect, Layer, Redacted, Schema } from "effect";
import * as PgClient from "@effect/sql-pg/PgClient";
`;
const KEY = `const key = Config.Redacted("KEY");\n`;
const MAILER = `class Mailer extends Context.Service()("Mailer") {}\n`;
const LIVE = `${KEY}${MAILER}const MailerLive = Layer.effect(Mailer)(Effect.gen(function* () {
  const value = Redacted.value(yield* key);
  return { send: () => Effect.log(value) };
}));\n`;
const APP = `export default Brick.App({ services: [], layer: MailerLive });\n`;
const ORDERS = `const orders = Brick.Service("orders", {});
export default Brick.App({ services: [orders] });\n`;
/** An action whose handler has `body`. */
const action = (body: string) =>
  `${KEY}${ORDERS}orders.action({ name: "pay", execute: function* ({ input }) { ${body} } });\n`;

/** A schedule of `orders` that reads the Config, called as `define`. */
const scheduled = (imported: string, define: string) =>
  `import ${imported} from "@brickkit/schedules";\n${KEY}${ORDERS}${define}(orders, { name: "prune", every: "1h", run: function* () { yield* key; } });\n`;

/** A webhook of `orders` whose handler reads the Config, declared as `define`. */
const hooked = (imported: string, define: string) =>
  `import ${imported} from "@brickkit/webhooks";\n${KEY}${ORDERS}${define}(orders, { name: "paid", execute: function* () { yield* key; } });\n`;

/** A durable run that reads the Config, on a listener or a schedule, with `durable` called as `wrap`. */
const durable = (imported: string, wrap: string, define: string) =>
  `import ${imported} from "@brickkit/workflows";\nimport { schedule } from "@brickkit/schedules";\n${KEY}${ORDERS}${define}run: ${wrap}(function* () { yield* key; }) });\n`;
const LISTENER = `orders.listener({ name: "refund", on: "x", `;

const REPORTED: Record<string, string> = {
  "a durable listener": durable("{ durable }", "durable", LISTENER),
  "a durable listener by an alias": durable(
    "{ durable as workflow }",
    "workflow",
    LISTENER,
  ),
  "a durable schedule by a namespace import": durable(
    "* as W",
    "W.durable",
    `schedule(orders, { name: "close", every: "1h", `,
  ),
  "a webhook": hooked("{ webhook }", "webhook"),
  "a webhook by a namespace import": hooked("* as W", "W.webhook"),
  "the secret lookup of a verifier": `import { stripeSignature, webhook } from "@brickkit/webhooks";
${KEY}${ORDERS}webhook(orders, { name: "paid", verify: stripeSignature({ secret: function* () { return yield* key; } }), execute: () => Effect.void });
`,
  "a schedule": scheduled("{ schedule }", "schedule"),
  "a schedule by a namespace import": scheduled("* as S", "S.schedule"),
  "a layer": LIVE + APP,
  "a Config with no name of its own":
    MAILER +
    `const MailerLive = Layer.effect(Mailer)(Effect.map(Config.Redacted("KEY"), (key) => ({ key })));\n` +
    APP,
  "a layer as a static member": `${KEY}class Mailer extends Context.Service()("Mailer") {
  static layer = Layer.effect(Mailer)(Effect.gen(function* () { return { key: yield* key }; }));
}
export default Brick.App({ services: [], layer: Mailer.layer });\n`,
  "a layer inside others": `${LIVE}const Rest = Layer.empty;
const layer = Layer.mergeAll(Rest, Layer.provide(MailerLive, Rest)).pipe(Layer.provideMerge(Rest));
export default Brick.App({ services: [], layer });\n`,
  "a client's layerConfig": `const layer = PgClient.layerConfig({ url: Config.Redacted("KEY") });
export default Brick.App({ services: [], layer });\n`,
  "a middleware": `${KEY}const SignedIn = Brick.Middleware({ provides: Caller, resolve: ({ request }) => Effect.gen(function* () {
  if (!request.headers.get("x")) return yield* new Brick.Unauthorized({ message: "no" });
  return { ok: Redacted.value(yield* Effect.orDie(key)) === "x" };
}) });
const orders = Brick.Service("orders", { middleware: [SignedIn] });
export default Brick.App({ services: [orders] });\n`,
  "a handler": action(`return { key: yield* key };`),
  "a command of a resource": `${KEY}const orders = Brick.Service("orders", {});
const order = orders.resource({ name: "order", table });
order.command("refund", { execute: function* () { return yield* key; } });
export default Brick.App({ services: [orders] });\n`,
  "a helper that a handler calls": `${KEY}const sign = Effect.fn("sign")(function* (text) { return text + (yield* key); });
${ORDERS}orders.action({ name: "pay", execute: function* () { return yield* sign("a"); } });\n`,
  "Config.all and Config.map": `const both = Config.all({ a: Config.String("KEY"), b: Config.String("LISTED") }).pipe(Config.map((x) => x));
${ORDERS}orders.action({ name: "pay", execute: function* () { return yield* both; } });\n`,
  "a schema of one value": `const key = Config.schema(Schema.String.check(Schema.isStartingWith("sk_")), "KEY");
${ORDERS}orders.action({ name: "pay", execute: function* () { return yield* key; } });\n`,
  "options made by a function": `${LIVE}const options = (layer) => ({ services: [], layer: Layer.merge(layer, MailerLive) });
export default Brick.App(options(Layer.empty));\n`,
  "options spread from an object": `${LIVE}const options = { services: [], layer: MailerLive };
export default Brick.App({ ...options });\n`,
};

const QUIET: Record<string, string> = {
  "a Config that Effect.as passes on as a value": `const layer = Layer.effectDiscard(Effect.as(Effect.void, Config.String("KEY")));
export default Brick.App({ services: [], layer });\n`,
  "a Config that a piped Effect.as passes on": `const layer = Layer.effectDiscard(Effect.void.pipe(Effect.as(Config.String("KEY"))));
export default Brick.App({ services: [], layer });\n`,
  "an app that a function makes": `${LIVE}export const makeApp = () => Brick.App({ services: [], layer: MailerLive });
export default Brick.App({ services: [] });\n`,
  "a variable that Brick checks": (LIVE + APP).replace(`"KEY"`, `"LISTED"`),
  "a Config nothing uses": KEY + ORDERS,
  "a layer the app does not have": `${LIVE}export default Brick.App({ services: [] });\n`,
  "a layer that another unused layer has": `${LIVE}const Unused = Layer.provide(Layer.empty, MailerLive);
export default Brick.App({ services: [] });\n`,
  "a member of a class the app has, with another member used": `${KEY}class Mailer extends Context.Service()("Mailer") {
  static smtp = Layer.effect(Mailer)(Effect.gen(function* () { return { key: yield* key }; }));
  static log = Layer.succeed(Mailer)({});
}
const orders = Brick.Service("orders", { uses: [Mailer] });
export default Brick.App({ services: [orders], layer: Mailer.log });\n`,
  "one of several layers in an object": `${LIVE}const layers = { smtp: MailerLive, log: Layer.empty };
export default Brick.App({ services: [], layer: layers.log });\n`,
  "a layer for production alone": `${LIVE}const layer = process.env.NODE_ENV === "production" ? MailerLive : Layer.empty;
export default Brick.App({ services: [], layer });\n`,
  "a layer that a Config picks": `${LIVE}const layer = Layer.unwrap(Effect.gen(function* () {
  if ((yield* Config.String("LISTED")) === "log") return Layer.empty;
  return MailerLive;
}));
export default Brick.App({ services: [], layer });\n`,
  "a layer picked inside a function": `${KEY}const layer = Layer.unwrap(Effect.gen(function* () {
  const smtp = Layer.effect(Mailer)(Effect.map(key, (key) => ({ key })));
  return process.env.SMTP ? smtp : Layer.empty;
}));
export default Brick.App({ services: [], layer });\n`,
  "a layer with a fallback": `${LIVE}export default Brick.App({ services: [], layer: MailerLive.pipe(Layer.catchCause(() => Layer.empty)) });\n`,
  "a default": (LIVE + APP).replace(
    `("KEY")`,
    `("KEY").pipe(Config.withDefault("x"))`,
  ),
  "a default, data first": (LIVE + APP).replace(
    `Config.Redacted("KEY")`,
    `Config.withDefault(Config.Redacted("KEY"), "x")`,
  ),
  "an option": action(`return yield* Config.option(key);`),
  "a read that recovers": action(
    `return yield* key.pipe(Effect.orElseSucceed(() => "x"));`,
  ),
  "a read as an exit": action(`return yield* Effect.exit(key);`),
  "a pipe step nobody knows": action(`return yield* key.pipe(orFallback);`),
  "a function nobody knows": action(`return yield* optional(key);`),
  "a read under a condition": action(
    `if (input.sms) yield* key; return input.sms && (yield* key);`,
  ),
  "a read after an early return": action(
    `if (!process.env.SMS) return; return yield* key;`,
  ),
  "a body with a fallback in Effect.fn": `${KEY}const sign = Effect.fn("sign")(function* () { return yield* key; }, Effect.catch(() => Effect.succeed("x")));
${ORDERS}orders.action({ name: "pay", execute: function* () { return yield* sign(); } });\n`,
  "a service the app does not have": `${KEY}const orders = Brick.Service("orders", {});
orders.action({ name: "pay", execute: function* () { return yield* key; } });
export default Brick.App({ services: [] });\n`,
  "an option of a database the app does not have": `const db = Brick.Database("x", { postgres: Config.Redacted("KEY") });
${ORDERS}`,
  "a listed record of a service the app does not have": `${KEY}const authConfig = { key };
const orders = Brick.Service("orders", { config: { ...authConfig } });
export default Brick.App({ services: [] });\n`,
  "a webhook of a service the app does not have": `import { webhook } from "@brickkit/webhooks";\n${KEY}const orders = Brick.Service("orders", {});
webhook(orders, { name: "paid", execute: function* () { yield* key; } });
export default Brick.App({ services: [] });\n`,
  "a schedule of a service the app does not have": `import { schedule } from "@brickkit/schedules";\n${KEY}const orders = Brick.Service("orders", {});
schedule(orders, { name: "prune", every: "1h", run: function* () { yield* key; } });
export default Brick.App({ services: [] });\n`,
  "a local of the same name": `${LIVE}const make = (MailerLive) => Brick.App({ services: [], layer: MailerLive });
export default make(Layer.empty);\n`,
  "a name that is not fixed": (LIVE + APP).replace(`"KEY"`, "`${prefix}_KEY`"),
  "a nested name": (LIVE + APP).replace(
    `("KEY")`,
    `("KEY").pipe(Config.nested("MAIL"))`,
  ),
  "a schema of several values": action(
    `return yield* Config.schema(Schema.Struct({ host: Schema.String }), "KEY");`,
  ),
  "a Config of another library": `import * as Brick from "@brickkit/core";
import { Config } from "other";
import { Context, Effect, Layer, Redacted } from "effect";
${LIVE}${APP}`,
  "an action defined under a condition": `${KEY}${ORDERS}if (process.env.KEY) orders.action({ name: "pay", execute: function* () { return yield* key; } });
`,
  "a layer that another replaces": `${LIVE}const options = { services: [], layer: MailerLive };
export default Brick.App({ ...options, layer: Layer.empty });\n`,
  "a layer that a spread may replace": `${LIVE}export default Brick.App({ services: [], layer: MailerLive, ...given });\n`,
  "a layer set again": `${LIVE}var layer = MailerLive;
layer = Layer.empty;
export default Brick.App({ services: [], layer });
`,
  "a Config that another picks, in a listed record": `const orders = Brick.Service("orders", {
  config: { key: Config.String("LISTED").pipe(Config.flatMap(() => Config.String("KEY"))) },
});
export default Brick.App({ services: [orders] });
`,
  "a provider of the app's own": `import { ConfigProvider } from "effect";
${LIVE}export default Brick.App({ services: [], layer: MailerLive.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KEY: "x" })))) });\n`,
  "a script": `${KEY}await Effect.runPromise(Effect.gen(function* () { yield* key; }));\n${ORDERS}`,
};

const files = (cases: Record<string, string>, folder: string) =>
  Object.entries(cases).map(([name, code], index) => ({
    name,
    file: `${folder}/${index}.js`,
    code: code.startsWith("import * as Brick") ? code : IMPORTS + code,
  }));

const reported = files(REPORTED, "reported");
const quiet = files(QUIET, "quiet");

it("reports each Config the app needs that Brick is not given, and nothing it is not certain of", () => {
  const { messages } = lintCases("declared-config", [...reported, ...quiet], {
    listedConfig: ["LISTED"],
  });
  const found = (cases: typeof quiet) =>
    cases
      .filter(({ file }) => messages.some((message) => message.file === file))
      .map(({ name }) => name);
  expect(found(quiet)).toEqual([]);
  expect(found(reported)).toEqual(Object.keys(REPORTED));
  expect(new Set(messages.map(({ message }) => message))).toEqual(
    new Set(["KEY"]),
  );
});

it("does nothing in an editor, where no app is loaded", () => {
  expect(lintCases("declared-config", reported).messages).toEqual([]);
});
