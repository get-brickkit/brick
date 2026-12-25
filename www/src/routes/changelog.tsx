import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { LessonText } from "@/components/tutorial/lesson-text";
import { releases } from "@/lib/changelog";
import { formatDate } from "@/lib/date";
import { marketingPages, socialMeta } from "@/lib/social";

const loadReleases = createServerFn({ method: "GET" }).handler(() => releases);

export const Route = createFileRoute("/changelog")({
  loader: () => loadReleases(),
  head: () => ({
    meta: socialMeta({ ...marketingPages["/changelog"], path: "/changelog" }),
  }),
  component: Changelog,
});

function Changelog() {
  const entries = Route.useLoaderData();
  return (
    <main className="py-14 sm:py-20">
      <header className="mb-14 max-w-3xl">
        <h1 className="text-5xl font-medium tracking-tight text-balance sm:text-7xl">
          Changelog
        </h1>
        <p className="mt-6 max-w-xl text-lg text-muted-foreground">
          What changed in Brick, written by hand, with the names of the people
          who did it.
        </p>
      </header>
      {entries.map(({ version, date, body, people }) => (
        <section
          key={version}
          id={version}
          className="grid gap-6 border-t border-border py-10 lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-14"
        >
          <header className="flex flex-wrap items-center gap-x-4 gap-y-3 self-start lg:sticky lg:top-24 lg:flex-col lg:items-start">
            <h2 className="text-2xl font-medium tracking-tight">
              <a href={`#${version}`} className="hover:text-gopher">
                {version}
              </a>
            </h2>
            {date ? (
              <time
                dateTime={date}
                className="font-mono text-xs text-muted-foreground"
              >
                {formatDate(date)}
              </time>
            ) : null}
            <ul className="flex -space-x-2" aria-label="Credits">
              {people.map(({ login, avatar }) =>
                avatar ? (
                  <li key={login}>
                    <a href={`https://github.com/${login}`} title={`@${login}`}>
                      <img
                        src={avatar}
                        alt={`@${login}`}
                        width={32}
                        height={32}
                        loading="lazy"
                        className="rounded-full border-2 border-background"
                      />
                    </a>
                  </li>
                ) : null,
              )}
            </ul>
          </header>
          <div className="prose max-w-3xl min-w-0 [&>div>:first-child]:mt-0">
            <LessonText body={body} />
          </div>
        </section>
      ))}
    </main>
  );
}
