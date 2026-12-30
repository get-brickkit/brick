import { Context, Effect, Schema } from "effect";
import * as Brick from "../../src";
import type { BrickClientAction, BrickClientSocket } from "../../src/client";

class User extends Context.Service<User, { id: string }>()("test/PageUser") {}

/** The user of the `user` cookie. */
const Session = Brick.Middleware({
  provides: User,
  error: Brick.Unauthorized,
  resolve: ({ request }) => {
    const id = /(?:^|; )user=(\w+)/.exec(
      request.headers.get("cookie") ?? "",
    )?.[1];
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
});

const COOKIES = [
  "a=1; Path=/; Expires=Wed, 21 Oct 2037 07:28:00 GMT",
  "b=2; HttpOnly",
  "c=3; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
];

/** Holds each `me` until as many as `size` wait, so that they really run at once. */
export const gate = { size: 1, waiting: [] as (() => void)[] };
const together = () =>
  new Promise<void>((resolve) => {
    gate.waiting.push(resolve);
    if (gate.waiting.length >= gate.size)
      for (const go of gate.waiting.splice(0)) go();
  });

/** Settles when `hang` or `endless` runs. */
export const hung = { started: Promise.withResolvers<void>() };

const users = Brick.Service("users", { middleware: [Session] });
const Asked = Schema.Struct({ n: Schema.NumberFromString });
const execute = function* ({ input }: { input: { n: number } }) {
  yield* Effect.promise(together);
  return { id: (yield* User).id, n: input.n };
};
const output = Schema.Struct({ id: Schema.String, n: Schema.Number });
users.action({ name: "me", method: "GET", input: Asked, output, execute });
users.action({
  name: "save",
  input: Schema.Struct({ n: Schema.Number }),
  output,
  execute,
});

const open = Brick.Service("open");
open.action({
  name: "headers",
  public: true,
  input: Schema.Struct({ text: Schema.optional(Schema.String) }),
  output: Schema.Record(Schema.String, Schema.String),
  execute: ({ ctx }) =>
    Effect.succeed(Object.fromEntries(ctx.request.headers.entries())),
});
open.action({
  name: "cookies",
  public: true,
  input: Schema.Struct({ status: Schema.Number, tag: Schema.String }),
  execute: ({ input }) =>
    Effect.succeed(
      new Response(JSON.stringify({ ok: true }), {
        status: input.status,
        headers: [
          ["content-type", "application/json"],
          ...COOKIES.map((cookie): [string, string] => [
            "set-cookie",
            `${input.tag}${cookie}`,
          ]),
        ],
      }),
    ),
});
// A handler that no abort reaches, as one that waits for a library.
open.action({
  name: "hang",
  public: true,
  execute: () =>
    Effect.sync(() => hung.started.resolve()).pipe(
      Effect.andThen(Effect.never),
      Effect.uninterruptible,
    ),
});
open.action({
  name: "endless",
  public: true,
  execute: () =>
    Effect.sync(() => {
      hung.started.resolve();
      return new Response(new ReadableStream({}));
    }),
});

export const services = [users, open];

const action = <I, O>(
  serviceName: string,
  name: string,
  method: "GET" | "POST" = "POST",
): BrickClientAction<I, O> => ({
  kind: "action",
  name,
  serviceName,
  config: { method, path: `/api/${serviceName}/${name}` },
});
type Me = { id: string; n: number };
export const contract = {
  users: {
    me: action<{ n: number }, Me>("users", "me", "GET"),
    save: action<{ n: number }, Me>("users", "save"),
  },
  open: {
    headers: action<{ text?: string }, Record<string, string>>(
      "open",
      "headers",
    ),
    cookies: action<{ status: number; tag: string }, unknown>(
      "open",
      "cookies",
    ),
    hang: action<undefined, unknown>("open", "hang"),
    endless: action<undefined, unknown>("open", "endless"),
    live: {
      kind: "socket",
      name: "live",
      serviceName: "open",
      config: { path: "/api/open/live" },
    } as unknown as BrickClientSocket<{ say: string }, { said: string }, {}>,
  },
};

export const cookiesOf = (tag: string) =>
  COOKIES.map((cookie) => `${tag}${cookie}`);

export const pageOf = (user?: string, init: RequestInit = {}) =>
  new Request("http://app.test/page", {
    ...init,
    headers: {
      ...(user && { cookie: `theme=dark; user=${user}` }),
      ...init.headers,
    },
  });
