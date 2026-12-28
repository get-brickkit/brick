import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { ViewOptionsPopover } from "fumadocs-ui/layouts/notebook/page";
import { ArrowLeftIcon } from "@/components/icons";
import { Suspense } from "react";
import { BlogMeta } from "@/components/blog-meta";
import { CopyPromptButton } from "@/components/copy-prompt-button";
import { EditOnGitHub } from "@/components/edit-on-github";
import { getMDXComponents } from "@/components/mdx";
import { blogSource } from "@/lib/blog";
import { blogClient } from "@/lib/collections";
import { gitConfig, repoUrl } from "@/lib/shared";
import { site } from "@/lib/site";
import { socialMeta } from "@/lib/social";

const loadPost = createServerFn({ method: "GET" })
  .validator((slug: string) => slug)
  .handler(({ data: slug }) => {
    const page = blogSource.getPage([slug]);
    if (!page) throw notFound();
    return {
      slug,
      path: page.path,
      title: page.data.title,
      description: page.data.description,
      url: page.url,
      date: page.data.date,
      author: page.data.author,
      category: page.data.category,
      version: page.data.version,
    };
  });

export const Route = createFileRoute("/blog/$slug")({
  loader: async ({ params }) => {
    const post = await loadPost({ data: params.slug });
    await blogClient.getPage(post.path)?.preload();
    return post;
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? socialMeta({
          title: `${loaderData.title} · Brick blog`,
          description: loaderData.description,
          path: loaderData.url,
          type: "article",
        })
      : [],
    scripts: loaderData
      ? [
          {
            type: "application/ld+json",
            children: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "BlogPosting",
              headline: loaderData.title,
              description: loaderData.description,
              datePublished: loaderData.date,
              author: { "@type": "Organization", name: loaderData.author },
              url: new URL(loaderData.url, site.url).href,
              image: new URL(`/og${loaderData.url}.png`, site.url).href,
            }),
          },
        ]
      : [],
  }),
  component: Post,
});

function Post() {
  return (
    <main className="py-10 sm:py-16">
      <Suspense fallback={<p>Loading article…</p>}>
        <Article />
      </Suspense>
    </main>
  );
}

function Article() {
  const post = Route.useLoaderData();
  const page = blogClient.getPage(post.path);
  if (!page) throw notFound();
  const MDX = page.body;
  return (
    <article className="mx-auto max-w-3xl">
      <nav className="mb-10 flex items-center justify-between gap-4">
        <Link
          to="/blog"
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" />
          All posts
        </Link>
        {post.category === "guide" && (
          <div className="flex items-center gap-2">
            <CopyPromptButton url={`/blog/${post.slug}.md`} />
            <ViewOptionsPopover
              markdownUrl={`/blog/${post.slug}.md`}
              githubUrl={`${repoUrl}/blob/${gitConfig.branch}/www/content/blog/${post.path}`}
            />
          </div>
        )}
      </nav>
      <header className="mb-10 border-b border-border pb-10">
        <BlogMeta {...post} />
        <h1 className="mt-6 text-4xl font-medium tracking-tight sm:text-6xl">
          {post.title}
        </h1>
        <p className="mt-5 text-lg leading-relaxed text-muted-foreground">
          {post.description}
        </p>
        <p className="mt-5 text-sm text-muted-foreground">By {post.author}</p>
      </header>
      <div className="prose min-w-0">
        <MDX components={getMDXComponents()} />
      </div>
      <footer className="mt-12 border-t border-border pt-6 text-xs">
        <EditOnGitHub path={`www/content/blog/${post.path}`} />
      </footer>
    </article>
  );
}
