/**
 * The small test library a lesson's `checks.ts` uses. It runs in the worker, in
 * the browser, and in `bun test`, so it imports nothing.
 */
import type { CheckResult } from "./protocol";

export interface Reply {
  /** The request that produced it, such as `POST /api/notes/create`. */
  readonly request: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface Api {
  request(
    method: string,
    path: string,
    body?: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<Reply>;
  get(path: string, headers?: Readonly<Record<string, string>>): Promise<Reply>;
  post(
    path: string,
    body?: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<Reply>;
  /** The lines the app wrote to the console since it started, oldest first. */
  logs(): readonly string[];
}

export interface Check {
  readonly title: string;
  run(api: Api): Promise<void>;
}

/** A failed expectation. Its message is what the learner reads. */
export class CheckFailed extends Error {
  override readonly name = "CheckFailed";
}

/** The checks of one lesson, in order. They share one running app. */
export const checks = (list: readonly Check[]): readonly Check[] => list;

/** One check: a title in the learner's words, and the requests that prove it. */
export const check = (
  title: string,
  run: (api: Api) => Promise<void>,
): Check => ({ title, run });

const show = (value: unknown): string => {
  if (value === undefined) return "nothing";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

const isReply = (value: unknown): value is Reply =>
  typeof value === "object" &&
  value !== null &&
  "status" in value &&
  "request" in value;

const matches = (actual: unknown, expected: unknown): boolean => {
  if (typeof expected !== "object" || expected === null)
    return Object.is(actual, expected);
  if (typeof actual !== "object" || actual === null) return false;
  return Object.entries(expected).every(([key, value]) =>
    matches((actual as Record<string, unknown>)[key], value),
  );
};

const equal = (a: unknown, b: unknown): boolean => {
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  )
    return Object.is(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        equal(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        ),
    )
  );
};

export interface Expectation {
  toBe(expected: unknown, hint?: string): void;
  toEqual(expected: unknown, hint?: string): void;
  /** Every field of `expected` is in the value, to any depth. Extra fields pass. */
  toMatchObject(expected: object, hint?: string): void;
  toHaveStatus(status: number, hint?: string): void;
}

/** The error message of a reply, when the body is a Brick error. */
const detail = (reply: Reply): string => {
  const body = reply.body as { code?: string; message?: string } | undefined;
  return body?.message ? ` (${body.code ?? "error"}: ${body.message})` : "";
};

export function expect(value: unknown): Expectation {
  const fail = (hint: string | undefined, plain: string): never => {
    throw new CheckFailed(hint ?? plain);
  };
  return {
    toBe(expected, hint) {
      if (!Object.is(value, expected))
        fail(hint, `Expected ${show(expected)}, got ${show(value)}.`);
    },
    toEqual(expected, hint) {
      if (!equal(value, expected))
        fail(hint, `Expected ${show(expected)}, got ${show(value)}.`);
    },
    toMatchObject(expected, hint) {
      if (!matches(value, expected))
        fail(hint, `Expected ${show(value)} to contain ${show(expected)}.`);
    },
    toHaveStatus(status, hint) {
      if (!isReply(value)) throw new CheckFailed("Expected a reply.");
      if (value.status !== status)
        throw new CheckFailed(
          `${hint ?? value.request} answered ${value.status}, expected ${status}${detail(value)}.`,
        );
    },
  };
}

/** Run the checks in order against one app. A failing check does not stop the next. */
export async function runChecks(
  list: readonly Check[],
  api: Api,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const { title, run } of list) {
    try {
      await run(api);
      results.push({ title, ok: true });
    } catch (error) {
      results.push({
        title,
        ok: false,
        message:
          error instanceof Error ? error.message : `Threw ${String(error)}`,
      });
    }
  }
  return results;
}
