import { afterAll, expect, it, spyOn, onTestFinished } from "bun:test";
import { inspect } from "node:util";
import { Chunk, Effect, Exit, Option, Result, Schema } from "effect";
import * as Brick from "../src";
import {
  decodePayload,
  encodePayload,
  makeEvents,
} from "../src/events/catalog";
import { prettyCause } from "../src/validation-issues";
import { postJson } from "./helpers";
import { cipher, randomCase, randomOf } from "./sensitive-schemas";
import { recordSpans } from "./record-spans";

/** `BRICK_CASES=50000 BRICK_SEED=1` runs more of them, or others. */
const CASES = Number(process.env.BRICK_CASES ?? 400);
const SEED = Number(process.env.BRICK_SEED ?? 1);

const app = (services: Brick.AnyService[]) => {
  return Brick.App({
    services,
    requestLogging: false,
    docs: false,
    layer: cipher,
  } as any);
};

/** Runs with the service that the schemas may need. */
const run = <A, E>(effect: Effect.Effect<A, E, any>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, cipher) as Effect.Effect<A, E>);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const parsed = (value: unknown) => {
  if (typeof value !== "string" || !value.startsWith("{")) return value;
  return JSON.parse(value) as unknown;
};

/** Why `less` is not `all` without some of its fields. */
function differs(all: unknown, less: unknown, at = ""): string | undefined {
  const [a, b] = [parsed(all), parsed(less)];
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${at}: ${b.length} of ${a.length} items`;
    for (const [index, item] of a.entries()) {
      const why = differs(item, b[index], `${at}/${index}`);
      if (why) return why;
    }
    return undefined;
  }
  if (isRecord(a) && isRecord(b)) {
    for (const key of Object.keys(b))
      if (!Object.hasOwn(a, key)) return `${at}/${key}: is new`;
    for (const [key, value] of Object.entries(a)) {
      if (Object.hasOwn(b, key)) {
        const why = differs(value, b[key], `${at}/${key}`);
        if (why) return why;
      }
    }
    return undefined;
  }
  return Object.is(a, b) ? undefined : `${at}: ${inspect(b)} for ${inspect(a)}`;
}

/** `value` with what the getters and prototypes of its objects give, which `inspect` does not show. */
function read(value: any): unknown {
  if (Array.isArray(value)) return value.map(read);
  if (value instanceof Map)
    return new Map([...value].map(([key, item]) => [key, read(item)]));
  if (value instanceof Set) return new Set([...value].map(read));
  if (typeof value !== "object" || value === null || value instanceof Date)
    return value;
  if (Option.isOption(value)) return Option.map(value, read);
  if (Result.isResult(value)) return Result.map(value, read);
  if (Exit.isExit(value)) return Exit.map(value, read);
  if (Chunk.isChunk(value)) return Chunk.map(value, read);
  const keys = new Set([
    ...Object.keys(value),
    ...["kind", "a", "b", "c", "d"].filter((key) => key in value),
  ]);
  return Object.fromEntries([...keys].map((key) => [key, read(value[key])]));
}

function withoutField(value: unknown, path: string[]): unknown {
  if (typeof value !== "object" || value === null) return value;
  const [key, ...rest] = path as [string, ...string[]];
  const copy: any = Array.isArray(value) ? [...value] : { ...value };
  if (rest.length) copy[key] = withoutField(copy[key], rest);
  else delete copy[key];
  return copy;
}

const tally = { refused: 0, answered: 0, inputs: 0, secrets: 0, revealed: 0 };

async function check(seed: number): Promise<string | undefined> {
  const random = randomOf(seed);
  const it = randomCase(random);
  const leaked = (where: string, text: string, secrets: string[]) => {
    const found = secrets.find((secret) => text.includes(secret));
    const at = found ? text.indexOf(found) : 0;
    return (
      found &&
      `${where} has ${found}: ${text.slice(Math.max(0, at - 90), at + 60)}`
    );
  };
  const declare = (marked: boolean, reveal?: any) => {
    const service = Brick.Service("s");
    const action = service.action({
      name: "get",
      output: it.schema(marked) as any,
      reveal,
      execute: () => Effect.succeed(it.value),
    });
    service.tool({
      name: "tell",
      description: "Tell it",
      output: it.schema(marked) as any,
      reveal,
      execute: () => Effect.succeed(it.value),
    } as any);
    return { service, action };
  };

  // What the same schema answers without its marks.
  const open = app([declare(false).service]);
  const openAnswer = await postJson(open, "/api/s/get");
  const openBody = await openAnswer.text();
  await open.stop();

  const shown = new Set<string>();
  const byField = random.chance(0.3);
  const reveal = byField
    ? ({ field }: { field: string }) =>
        Effect.sync(() => {
          const yes = field.length % 2 === 0;
          if (yes) shown.add(field);
          return yes;
        })
    : undefined;
  let made: ReturnType<typeof declare>;
  try {
    made = declare(true, reveal);
  } catch (error) {
    tally.refused++;
    return it.mayRefuse ? undefined : `refused: ${(error as Error).message}`;
  }
  const logs: string[] = [];
  const spies = (["log", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(
        args
          .map((arg) =>
            typeof arg === "string" ? arg : inspect(arg, { depth: 9 }),
          )
          .join(" "),
      );
    }),
  );
  Brick.spanStore.clear();
  const marked = app([made.service]);
  try {
    const answer = await postJson(marked, "/api/s/get");
    const body = await answer.text();
    if (answer.status !== openAnswer.status)
      return `answers ${answer.status} for ${openAnswer.status}: ${body} ${logs.join().slice(0, 700)}`;
    if (answer.status !== 200) return undefined;
    tally.answered++;
    const result = read(await run(made.action.run() as Effect.Effect<unknown>));
    const local = inspect(result, { depth: 30 });
    const answered = await run(
      Brick.createMcpHandler({
        registry: Brick.createMcpRegistry({ services: [made.service] }),
        serverInfo: { name: "test", version: "1" },
      })(
        new Request("http://localhost/mcp", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "tell", arguments: {} },
          }),
        }),
      ) as Effect.Effect<Response>,
    );
    const mcp = await answered.text();
    if (
      !mcp.includes('"isError":false') &&
      !mcp.includes('"structuredContent"')
    )
      return `MCP did not answer: ${mcp}`;
    if (!byField) {
      tally.secrets += it.secret.length;
      const why =
        leaked("the answer", body, it.secret) ??
        leaked("run", local, it.secret) ??
        leaked("MCP", mcp, it.secret);
      if (why) return why;
    } else {
      if (shown.size) tally.revealed++;
      // What `reveal` allowed is where it said, and nowhere else.
      let rest = result;
      for (const field of shown)
        rest = withoutField(rest, field.split("/").slice(1));
      const hidden = it.secret.filter(
        (secret) =>
          !local.includes(secret) && !local.includes(secret.toUpperCase()),
      );
      const why =
        leaked(
          "what is not revealed",
          inspect(rest, { depth: 30 }),
          it.secret,
        ) ??
        leaked("the answer", body, hidden) ??
        leaked("MCP", mcp, hidden);
      if (why) return why;
    }
    const why = differs(JSON.parse(openBody), JSON.parse(body));
    if (why) return `not the open answer, ${why}\n${openBody}\n${body}`;
    const stays = it.texts.filter((text) => !it.mayGo.includes(text));
    const lost = stays.find(
      (text) => openBody.includes(text) && !body.includes(text),
    );
    if (lost) return `lost ${lost}\n${openBody}\n${body}`;

    // The same value as an event payload that a custom check refuses, or throws at: the error names no text of it.
    const throws = random.chance(0.3);
    const refused = Schema.Struct({
      held: (it.schema(false) as any).check(
        Schema.makeFilter((value: unknown) => {
          const quote = `refused ${inspect(read(value), { depth: 30 })}`;
          if (throws) throw new Error(quote);
          return quote;
        }),
      ),
    }) as any;
    const { sent } = makeEvents("s", { sent: refused });
    const coded = await Promise.all(
      [
        encodePayload(sent, { held: it.value }),
        decodePayload(sent, { held: JSON.parse(openBody) }),
      ].map((coding) =>
        run(
          Effect.match(
            Effect.sandbox(coding as Effect.Effect<unknown, Error>),
            {
              onFailure: (cause) => `${prettyCause(cause)}${inspect(cause)}`,
              onSuccess: () => "passed",
            },
          ),
        ),
      ),
    );
    if (coded.includes("passed")) return `a refused payload ${coded.join()}`;
    const told = leaked("an event's error", coded.join("\n"), it.texts);
    if (told) return told;

    // The same value as an input: what the call writes of it.
    const input = await run(
      Effect.exit(
        Schema.encodeUnknownEffect(
          Schema.toCodecJson(
            Schema.Struct({ held: it.schema(false) as any }) as any,
          ) as any,
        )({ held: it.value }),
      ),
    );
    if (Exit.isFailure(input)) return undefined;
    tally.inputs++;
    let received: string[] = [];
    const taking = Brick.Service("t");
    taking.action({
      name: "take",
      input: Schema.Struct({ held: it.schema(true) as any }) as any,
      execute: function* ({ input }: any) {
        // A union may have dropped some; the lower case form encodes the upper case one.
        const got = inspect(input, { depth: 30 });
        const said = it.secret.filter(
          (secret) =>
            got.includes(secret) || got.includes(secret.toUpperCase()),
        );
        received = said;
        yield* Effect.log("whole", input);
        for (const secret of said)
          yield* Effect.log(`GET /x/${encodeURIComponent(secret)}?q=${secret}`);
        yield* Effect.annotateCurrentSpan("held", input.held);
        return yield* new Brick.InternalServerError({
          message: `no ${said.join(" ")}`,
          details: { said, input },
        });
      } as any,
    });
    logs.length = 0;
    Brick.spanStore.clear();
    const app2 = app([taking]);
    const failed = await postJson(app2, "/api/t/take", input.value);
    const failure = await failed.text();
    const trace = JSON.stringify(Brick.spanStore.spans());
    await app2.stop();
    if (failed.status === 400) return undefined;
    return (
      leaked("a log line", logs.join("\n"), received) ??
      leaked("the error", failure, received) ??
      leaked("a span", trace, received)
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
    await marked.stop();
  }
}

it(`keeps marked values out of all that ${CASES} random schemas answer and log`, async () => {
  onTestFinished(recordSpans());
  const wrong: string[] = [];
  for (let seed = SEED; seed < SEED + CASES && wrong.length < 12; seed++) {
    const why = await check(seed).catch((error) => `threw ${inspect(error)}`);
    if (why) wrong.push(`seed ${seed}: ${why}`);
  }
  expect(wrong).toEqual([]);
  expect(tally.answered).toBeGreaterThan(CASES / 4);
}, 3_600_000);
afterAll(() => {
  if (process.env.BRICK_CASES) console.log(tally);
});
