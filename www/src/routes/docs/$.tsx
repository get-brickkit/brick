import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  MarkdownCopyButton,
  ViewOptionsPopover,
} from "fumadocs-ui/layouts/notebook/page";
import { Suspense, use, useState } from "react";

import { AISearch, AISearchPanel } from "@/components/ai/search";
import { EditOnGitHub } from "@/components/edit-on-github";
import { Wordmark } from "@/components/logo";
import { getMDXComponents } from "@/components/mdx";
import { docsClient } from "@/lib/collections";
import { baseOptions } from "@/lib/layout.shared";
import { gitConfig, repoUrl } from "@/lib/shared";
import { canonicalRedirect } from "@/lib/redirects";
import { slugsToMarkdownPath, source } from "@/lib/source";
import { socialMeta } from "@/lib/social";

export const Route = createFileRoute("/docs/$")({
  beforeLoad: ({ location }) => {
    const target = canonicalRedirect(location.pathname);
    if (target) throw redirect({ href: target, statusCode: 308 });
  },
  component: Page,
  loader: async ({ params }) => {
    const slugs = params._splat?.split("/") ?? [];
    const data = await serverLoader({ data: slugs });
    await docsClient.getPage(data.path)?.preload();
    return data;
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? socialMeta({
          title: `${loaderData.title} · Brick docs`,
          description: loaderData.description,
          path: loaderData.url,
        })
      : [],
  }),
});

const serverLoader = createServerFn({
  method: "GET",
})
  .validator((slugs: string[]) => slugs)
  .handler(async ({ data: slugs }) => {
    const page = source.getPage(slugs);
    if (!page) throw notFound();

    return {
      title: page.data.title,
      description: page.data.description ?? "",
      url: page.url,
      markdownUrl: slugsToMarkdownPath(page.slugs),
      pageTree: await source.serializePageTree(source.getPageTree()),
      path: page.path,
      lastModified: page.data.lastModified?.toISOString(),
    };
  });

const lastUpdatedFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function TocFooter({
  path,
  lastModified,
}: {
  path: string;
  lastModified?: string;
}) {
  return (
    <div className="mt-4 shrink-0 border-t border-border pt-4 text-xs text-muted-foreground">
      {path.startsWith("reference/api/") ? (
        // Built from the JSDoc in the source; there is no file here to edit.
        <p>
          Generated from the JSDoc above each export. Edit the comment there.
        </p>
      ) : (
        <EditOnGitHub path={`www/content/docs/${path}`} />
      )}
      {lastModified ? (
        <p className="mt-2">
          Last updated{" "}
          <time dateTime={lastModified}>
            {lastUpdatedFormat.format(new Date(lastModified))}
          </time>
        </p>
      ) : null}
    </div>
  );
}

function Content({
  path,
  title,
  description,
  markdownUrl,
  lastModified,
}: {
  path: string;
  title: string;
  description: string;
  markdownUrl: string;
  lastModified?: string;
}) {
  const page = docsClient.getPage(path);
  if (!page) throw notFound();
  const { toc } = use(page.load());
  const MDX = page.body;
  const tocFooter = <TocFooter path={path} lastModified={lastModified} />;
  return (
    <DocsPage
      toc={toc}
      tableOfContent={{
        footer: tocFooter,
      }}
      tableOfContentPopover={{ footer: tocFooter }}
    >
      <DocsTitle>{title}</DocsTitle>
      <DocsDescription>{description}</DocsDescription>
      <div className="-mt-4 flex flex-row items-center gap-2 border-b pb-6">
        <MarkdownCopyButton
          markdownUrl={markdownUrl}
          data-umami-event="docs-copy-markdown"
        />
        <ViewOptionsPopover
          markdownUrl={markdownUrl}
          githubUrl={`${repoUrl}/blob/${gitConfig.branch}/www/content/docs/${path}`}
        />
        <a
          href="/llms.txt"
          className="text-xs text-fd-muted-foreground hover:text-fd-foreground"
        >
          llms.txt
        </a>
      </div>
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
}

function Page() {
  const { path, pageTree, title, description, markdownUrl, lastModified } =
    useFumadocsLoader(Route.useLoaderData());
  const [chatOpen, setChatOpen] = useState(false);

  return (
    <AISearch open={chatOpen} onOpenChange={setChatOpen}>
      <DocsLayout
        {...baseOptions()}
        nav={{ title: <Wordmark />, url: "/" }}
        themeSwitch={{ enabled: false }}
        searchToggle={{
          sm: { "data-umami-event": "search-open" } as never,
          full: { "data-umami-event": "search-open" } as never,
        }}
        tabMode="navbar"
        links={[{ type: "main", text: "Blog", url: "/blog" }]}
        tree={pageTree}
        aiChat={{
          open: chatOpen,
          onOpenChange: setChatOpen,
          trigger: true,
          panel: <AISearchPanel />,
        }}
      >
        <Suspense>
          <Content
            path={path}
            title={title}
            description={description}
            markdownUrl={markdownUrl}
            lastModified={lastModified}
          />
        </Suspense>
      </DocsLayout>
    </AISearch>
  );
}
