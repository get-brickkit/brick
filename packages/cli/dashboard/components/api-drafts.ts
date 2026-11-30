/*
 * What was typed into Try it, kept per operation so it is still there when
 * the reader opens another operation and comes back, or reloads the page (the
 * reference has always done this: Fumadocs OpenAPI stored it under the same
 * `brick-dashboard-openapi-` prefix). localStorage can be refused (a private
 * window, blocked site data), so a copy lives in memory too and the page works
 * without storage.
 */
import { Option, Schema } from "effect";

export const DRAFT_PREFIX = "brick-dashboard-openapi-";

export const SavedDraft = Schema.Struct({
  /** Which of the operation's servers to call. */
  server: Schema.Number,
  /** What was typed into each parameter, by `fieldKey`. */
  values: Schema.Record(Schema.String, Schema.String),
  contentType: Schema.String,
  body: Schema.String,
});
export type SavedDraft = typeof SavedDraft.Type;

const decodeDraft = Schema.decodeUnknownOption(SavedDraft);

const memory = new Map<string, string>();

// Memory first: it holds the latest write of this session, even one that storage refused.
const read = (key: string): string | undefined => {
  const kept = memory.get(key);
  if (kept !== undefined) return kept;
  try {
    return globalThis.localStorage?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
};

const write = (key: string, value: string): void => {
  memory.set(key, value);
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Kept in memory only.
  }
};

/** The operation's saved inputs, or `undefined` when there are none (or they are not what was saved). */
export function loadDraft(operation: string): SavedDraft | undefined {
  const text = read(`${DRAFT_PREFIX}${operation}`);
  if (text === undefined) return undefined;
  try {
    return Option.getOrUndefined(decodeDraft(JSON.parse(text)));
  } catch {
    return undefined;
  }
}

export function saveDraft(operation: string, draft: SavedDraft): void {
  write(`${DRAFT_PREFIX}${operation}`, JSON.stringify(draft));
}

const LANGUAGE_KEY = `${DRAFT_PREFIX}code-language`;

/** The sample language last picked, for every operation. */
export const loadLanguage = (): string | undefined => read(LANGUAGE_KEY);
export const saveLanguage = (id: string): void => write(LANGUAGE_KEY, id);

/** Forget everything kept in memory; for tests. */
export const forgetDrafts = (): void => memory.clear();
