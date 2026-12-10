import { createFileRoute, notFound } from "@tanstack/react-router";
import { blogSource, getBlogPrompt } from "@/lib/blog";
import { markdownResponse } from "@/lib/source";

export const Route = createFileRoute("/blog/{$slug}.md")({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const page = blogSource.getPage([params.slug]);
        if (!page) throw notFound();
        return markdownResponse(await getBlogPrompt(page), {
          copyOf: page.url,
        });
      },
    },
  },
});
