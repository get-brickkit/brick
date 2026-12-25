import { createFileRoute } from "@tanstack/react-router";
import { blogSource } from "@/lib/blog";
import { getExamples } from "@/lib/examples";
import { getLessons } from "@/lib/tutorial";
import { site } from "@/lib/site";
import { marketingPages } from "@/lib/social";
import { source } from "@/lib/source";

export const Route = createFileRoute("/sitemap.xml")({
  server: {
    handlers: {
      GET() {
        const entries: [path: string, modified?: string][] = [];
        const add = (path: string, modified?: string) =>
          entries.push([path, modified]);
        for (const path of Object.keys(marketingPages)) add(path);
        for (const page of source.getPages())
          add(page.url, page.data.lastModified?.toISOString());
        for (const page of blogSource.getPages())
          add(
            page.url,
            page.data.lastModified?.toISOString() ?? page.data.date,
          );
        for (const example of getExamples()) add(`/examples/${example.slug}`);
        for (const lesson of getLessons()) add(`/tutorial/${lesson.slug}`);
        const urls = entries
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, modified]) => {
            const url = new URL(path, site.url).href.replaceAll("&", "&amp;");
            const stamp = modified ? `<lastmod>${modified}</lastmod>` : "";
            return `  <url><loc>${url}</loc>${stamp}</url>`;
          });
        return new Response(
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
            ...urls,
            "</urlset>",
          ].join("\n"),
          { headers: { "Content-Type": "application/xml; charset=utf-8" } },
        );
      },
    },
  },
});
