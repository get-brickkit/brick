import { createOpenAI } from "@ai-sdk/openai";
import { convertToModelMessages, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { source } from "@/lib/source";
import { Document, type DocumentData } from "flexsearch";
import { ChatUIMessage, SearchTool } from "../components/ai/search";
import { createFileRoute } from "@tanstack/react-router";
import {
  clientContext,
  overLimit,
  type RateLimiter,
  readMessages,
  searchBudget,
} from "@/lib/chat-limits";

interface CustomDocument extends DocumentData {
  url: string;
  title: string;
  description: string;
  content: string;
}
const searchServer = createSearchServer();

async function createSearchServer() {
  const search = new Document<CustomDocument>({
    document: {
      id: "url",
      index: ["title", "description", "content"],
      store: true,
    },
  });

  const docs = await Promise.all(
    source.getPages().map(async (page) => {
      return {
        title: page.data.title,
        description: page.data.description,
        url: page.url,
        content: await page.data.getText("processed"),
      } as CustomDocument;
    }),
  );

  for (const doc of docs) search.add(doc);

  return search;
}

// Built per request: Workers fill process.env with their secrets per request.
const createModel = () =>
  createOpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: process.env.OPENAI_BASE_URL,
  }).chat(process.env.OPENAI_MODEL!);

// Nitro's Cloudflare handler keeps the Worker's bindings here.
const rateLimiter = () =>
  (globalThis as { __env__?: { CHAT_RATE_LIMITER?: RateLimiter } }).__env__
    ?.CHAT_RATE_LIMITER;

const systemPrompt = [
  "You are an AI assistant for a documentation site.",
  "Use the `search` tool to retrieve relevant docs context before answering when needed.",
  "The `search` tool returns raw JSON results from documentation. Use those results to ground your answer and cite sources as markdown links using the document `url` field when available.",
  "If you cannot find the answer in search results, say you do not know and suggest a better search query.",
].join("\n");

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async (ctx) => {
        const req = ctx.request;
        const refused = await overLimit(
          req,
          rateLimiter(),
          import.meta.env.DEV,
        );
        if (refused) return refused;
        const messages = await readMessages(req);
        if (messages instanceof Response) return messages;

        const result = streamText({
          model: createModel(),
          instructions: systemPrompt,
          stopWhen: stepCountIs(5),
          maxOutputTokens: 2_000,
          tools: {
            search: searchTool(),
          },
          messages: await convertToModelMessages<ChatUIMessage>(messages, {
            convertDataPart(part) {
              if (part.type === "data-client")
                return {
                  type: "text",
                  text: clientContext(part.data),
                };
            },
          }),
        });

        return result.toUIMessageStreamResponse();
      },
    },
  },
});

const searchTool = () => {
  const within = searchBudget();
  return tool({
    description: "Search the docs content and return raw JSON results.",
    inputSchema: z.object({
      query: z.string(),
      limit: z.number().int().min(1).max(10).default(10),
    }),
    async execute({ query, limit }) {
      const search = await searchServer;
      return within(
        await search.searchAsync(query, {
          limit,
          merge: true,
          enrich: true,
        }),
      );
    },
  }) satisfies SearchTool;
};
