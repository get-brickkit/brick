import {
  createMiddleware,
  createCsrfMiddleware,
  createStart,
} from "@tanstack/react-start";
import { isMarkdownPreferred } from "fumadocs-core/negotiation";
import {
  openapi,
  agentResponse,
  homepageMarkdown,
  markdownNotFound,
} from "./lib/agent-readiness";
import { docsRoute } from "@/lib/shared";
import { getLLMText, markdownResponse, source } from "./lib/source";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

const llmMiddleware = createMiddleware().server(async ({ next, request }) => {
  const url = new URL(request.url);
  const wantsMarkdown = isMarkdownPreferred(request, {
    markdownMediaTypes: ["text/markdown"],
  });

  if (url.pathname === "/openapi.json") return Response.json(openapi);
  if (url.pathname === "/" && wantsMarkdown) {
    return markdownResponse(homepageMarkdown, { negotiated: true });
  }
  if (
    (url.pathname === docsRoute || url.pathname.startsWith(`${docsRoute}/`)) &&
    !url.pathname.endsWith(".md")
  ) {
    const slugs = url.pathname
      .slice(docsRoute.length)
      .split("/")
      .filter((v) => v.length > 0);
    if (wantsMarkdown) {
      const page = source.getPage(slugs);
      if (!page) return markdownNotFound();
      return markdownResponse(await getLLMText(page), {
        negotiated: true,
        canonicalPath: page.url,
      });
    }
    const result = await next();
    result.response.headers.append("Vary", "Accept");
    return result;
  }

  const originalRequest = request.clone();
  // The HTML router rejects Markdown-only Accept headers before rendering 404s.
  if (wantsMarkdown) {
    request.headers.set("Accept", "text/html");
  }
  const result = await next();
  return agentResponse(originalRequest, result);
});

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [csrfMiddleware, llmMiddleware],
  };
});
