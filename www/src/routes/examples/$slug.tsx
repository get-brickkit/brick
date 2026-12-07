import { socialMeta } from "@/lib/social";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { ArrowLeftIcon, ArrowUpRightIcon } from "lucide-react";
import { ExampleCard } from "@/components/examples/example-card";
import { ServiceGraph } from "@/components/examples/service-graph";
import { InstallCommand } from "@/components/install-command";
import {
  exampleCloneCommand,
  exampleGitHubUrl,
  exampleLicenseUrl,
  exampleStats,
  getExample,
  getExamples,
  tagDocsHref,
} from "@/lib/examples";

export const Route = createFileRoute("/examples/$slug")({
  loader: ({ params }) => {
    const example = getExample(params.slug);
    if (!example) throw notFound();
    return example;
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? socialMeta({
          title: `${loaderData.title}: Brick example app`,
          description: loaderData.description,
          path: `/examples/${loaderData.slug}`,
        })
      : [],
  }),
  component: ExampleDetail,
});

const chip = "border border-border px-2 py-1 text-xs";
const external = { target: "_blank", rel: "noreferrer" } as const;

function Section({
  title,
  children,
}: {
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="max-w-3xl">
      <h2 className="mb-4 text-2xl font-medium tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

function Meta({
  label,
  children,
}: {
  readonly label: string;
  readonly children: React.ReactNode;
}) {
  return (
    <div>
      <dt className="mb-2 text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

function ExampleDetail() {
  const example = Route.useLoaderData();
  const { services } = example.architecture;
  const stats = exampleStats(example);
  const others = getExamples().filter(({ slug }) => slug !== example.slug);
  const graph = (
    <div>
      <ServiceGraph services={services} />
      <p className="mt-3 text-xs text-muted-foreground">
        Service graph: {stats.services} services, {stats.actions} actions,{" "}
        {stats.tables} tables
      </p>
    </div>
  );

  return (
    <main className="space-y-16 py-14 sm:py-20">
      <header className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
        <div className="min-w-0 max-w-3xl">
          <Link
            to="/examples"
            className="mb-8 inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeftIcon className="size-4" /> All examples
          </Link>
          <h1 className="text-4xl font-medium tracking-tight sm:text-6xl">
            {example.title}
          </h1>
          <p className="mt-5 text-lg leading-relaxed text-muted-foreground">
            {example.description}
          </p>
          <div className="mt-8">
            <InstallCommand command={exampleCloneCommand(example.slug)} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 lg:pb-0.5">
          {example.demo && (
            <a
              href={example.demo}
              {...external}
              className="home-button home-button-primary h-11"
            >
              Live demo <ArrowUpRightIcon className="size-4" />
            </a>
          )}
          <a
            href={exampleGitHubUrl(example.slug)}
            {...external}
            data-umami-event="github-click"
            data-umami-event-location="example-detail"
            data-umami-event-slug={example.slug}
            className="inline-flex h-11 items-center gap-2 rounded-lg border px-4 text-sm transition-colors hover:border-foreground/25"
          >
            Open in GitHub <ArrowUpRightIcon className="size-4" />
          </a>
        </div>
      </header>

      <div className="grid gap-x-12 gap-y-16 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="min-w-0 lg:col-start-1">
          {example.image ? (
            <img
              src={example.image}
              alt={`${example.title} running`}
              className="w-full rounded-lg border"
            />
          ) : (
            graph
          )}
        </div>

        <aside className="min-w-0 lg:sticky lg:top-24 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-start">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-6 border-y py-6 sm:grid-cols-3 lg:grid-cols-1">
            <Meta label="Repository">
              <a
                href={exampleGitHubUrl(example.slug)}
                {...external}
                className="inline-flex items-center gap-1 transition-colors hover:text-gopher-ink"
              >
                examples/{example.slug}{" "}
                <ArrowUpRightIcon className="size-3.5" />
              </a>
            </Meta>
            <Meta label="License">
              <a
                href={exampleLicenseUrl}
                {...external}
                className="inline-flex items-center gap-1 transition-colors hover:text-gopher-ink"
              >
                MIT <ArrowUpRightIcon className="size-3.5" />
              </a>
            </Meta>
            <Meta label="Checks">brick lint, no problems</Meta>
            <div className="col-span-full">
              <Meta label="Uses">
                <ul className="flex flex-wrap gap-2">
                  {example.tags.map((tag) => {
                    const href = tagDocsHref(tag);
                    return (
                      <li key={tag}>
                        {href ? (
                          <a
                            href={href}
                            className={`${chip} block transition-colors hover:border-foreground/25`}
                          >
                            {tag}
                          </a>
                        ) : (
                          <span className={`${chip} block`}>{tag}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Meta>
            </div>
            {example.stack.length > 0 && (
              <div className="col-span-full">
                <Meta label="Stack">
                  <ul className="flex flex-wrap gap-2">
                    {example.stack.map((item) => (
                      <li key={item} className={chip}>
                        {item}
                      </li>
                    ))}
                  </ul>
                </Meta>
              </div>
            )}
          </dl>
        </aside>

        <div className="min-w-0 space-y-16 lg:col-start-1">
          {example.features.length > 0 && (
            <Section title="What it does">
              <ul className="list-disc space-y-2 pl-5 leading-relaxed marker:text-muted-foreground">
                {example.features.map((feature) => (
                  <li key={feature}>{feature}</li>
                ))}
              </ul>
            </Section>
          )}

          {example.howItWorks.length > 0 && (
            <Section title="How it works">
              <ol className="list-decimal space-y-2 pl-5 leading-relaxed marker:text-muted-foreground">
                {example.howItWorks.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </Section>
          )}

          {example.image && <Section title="Service graph">{graph}</Section>}

          {example.customize.length > 0 && (
            <Section title="Make it yours">
              <table className="w-full text-left text-sm">
                <thead className="hidden sm:table-header-group">
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="py-2 pr-6 font-normal">File</th>
                    <th className="py-2 font-normal">Change</th>
                  </tr>
                </thead>
                <tbody>
                  {example.customize.map(({ file, change }) => (
                    <tr
                      key={file}
                      className="block border-b py-3 sm:table-row sm:py-0"
                    >
                      <td className="block break-all pb-1 sm:table-cell sm:w-[45%] sm:py-3 sm:pr-6">
                        <a
                          href={exampleGitHubUrl(example.slug, file)}
                          {...external}
                          className="font-mono text-xs transition-colors hover:text-gopher-ink"
                        >
                          {file}
                        </a>
                      </td>
                      <td className="block text-muted-foreground sm:table-cell sm:py-3">
                        {change}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          )}

          {example.docs.length > 0 && (
            <Section title="Docs">
              <ul className="space-y-2">
                {example.docs.map(({ title, href }) => (
                  <li key={href}>
                    <a
                      href={href}
                      className="inline-flex items-center gap-1.5 transition-colors hover:text-gopher-ink"
                    >
                      {title} <ArrowUpRightIcon className="size-4" />
                    </a>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      </div>

      {others.length > 0 && (
        <section aria-label="More examples">
          <h2 className="mb-6 text-2xl font-medium tracking-tight">
            More examples
          </h2>
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {others.map((other) => (
              <ExampleCard key={other.slug} example={other} />
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
