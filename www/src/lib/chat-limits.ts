import { z } from "zod";
import type { ChatUIMessage } from "../components/ai/search";

// /api/chat is open to anyone and each call costs money, so what one request
// can send and one client can ask for is bounded here.
export const MAX_MESSAGES = 20;
export const MAX_CHARACTERS = 40_000;
/** The longest question the chat box sends. It leaves room for the page's address. */
export const MAX_QUESTION = 30_000;
/** An answer has a text part for each of its 5 steps, a question has 2 parts. */
const MAX_PARTS = 10;
/** What all searches of one request may give the model, and one page of it. */
export const SEARCH_CHARACTERS = 120_000;
const PAGE_CHARACTERS = 8_000;
// Room for JSON escapes, ids and 4-byte characters around the text.
const MAX_BODY_BYTES = 256 * 1024;

const Body = z.object({
  messages: z
    .array(
      z.object({
        id: z.string().default(""),
        role: z.enum(["user", "assistant"]),
        parts: z
          .array(
            z.discriminatedUnion("type", [
              z.object({ type: z.literal("text"), text: z.string() }),
              z.object({
                type: z.literal("data-client"),
                data: z.object({ location: z.string() }),
              }),
            ]),
          )
          .max(MAX_PARTS),
      }),
    )
    .min(1)
    .max(MAX_MESSAGES),
});

/** How a part reads to the model. */
export const clientContext = (data: { location: string }) =>
  `[Client Context: ${JSON.stringify(data)}]`;

const charactersIn = (messages: Pick<ChatUIMessage, "parts">[]) =>
  messages
    .flatMap((message) => message.parts)
    .reduce(
      (sum, part) =>
        sum +
        (part.type === "text"
          ? part.text.length
          : part.type === "data-client"
            ? clientContext(part.data).length
            : 0),
      0,
    );

/** Search results as the tool gives them to the model. */
interface Found {
  doc?: { content: string } | null;
}

/**
 * Cuts the search results of one chat request to `SEARCH_CHARACTERS` in all,
 * however many searches the model asks for: every later step sends them again.
 */
export function searchBudget() {
  let left = SEARCH_CHARACTERS;
  return <T extends Found>(results: T[]): T[] => {
    const kept: T[] = [];
    for (const result of results) {
      const short = result.doc
        ? {
            ...result,
            doc: {
              ...result.doc,
              content: result.doc.content.slice(0, PAGE_CHARACTERS),
            },
          }
        : result;
      const size = JSON.stringify(short).length;
      if (size > left) break;
      left -= size;
      kept.push(short);
    }
    return kept;
  };
}

/** What the browser sends: the newest messages that fit, without the search results, which the server looks up again. */
export function messagesToSend(messages: ChatUIMessage[]): ChatUIMessage[] {
  const recent = messages
    .map(({ id, role, parts }) => ({
      id,
      role,
      parts: parts
        .filter((part) => part.type === "text" || part.type === "data-client")
        .slice(-MAX_PARTS),
    }))
    .filter((message) => message.parts.length > 0)
    .slice(-MAX_MESSAGES);
  while (recent.length > 1 && charactersIn(recent) > MAX_CHARACTERS)
    recent.shift();
  return recent;
}

/** What the chat box tells the visitor of a refused request. */
export const chatFailure = (status: number): string =>
  status === 429
    ? "Too many questions in a short time. Wait a minute, then try again."
    : status === 413
      ? "This chat is too long. Clear it, then ask again."
      : "The chat could not answer. Try again later.";

const refuse = (status: number) => new Response(null, { status });

async function readBody(request: Request): Promise<string | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      // Not awaited: the other half of a cloned request would hold it up.
      void reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The messages of a chat request, or the response that refuses it: 400 for a body that is not one, 413 for one that is too long. */
export async function readMessages(
  request: Request,
): Promise<ChatUIMessage[] | Response> {
  const text = await readBody(request);
  if (text === undefined) return refuse(413);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refuse(400);
  }
  const body = Body.safeParse(json);
  if (!body.success) return refuse(400);
  const { messages } = body.data;
  return charactersIn(messages) > MAX_CHARACTERS ? refuse(413) : messages;
}

/** The Workers rate limit binding `CHAT_RATE_LIMITER` of wrangler.json. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Whom a limit counts. One IPv6 customer holds a whole /64, so the rest of the address is left out. */
export function clientKey(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":") : [];
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
}

/** Refuses a client over its limit with 429. Without the binding only the dev server answers. */
export async function overLimit(
  request: Request,
  limiter: RateLimiter | undefined,
  dev: boolean,
): Promise<Response | undefined> {
  if (!limiter) return dev ? undefined : refuse(503);
  // Cloudflare sets this header itself and drops one that a client sends.
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { success } = await limiter.limit({ key: clientKey(ip) });
  return success ? undefined : refuse(429);
}
