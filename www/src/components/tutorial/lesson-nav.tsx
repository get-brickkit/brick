import { Link } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ListIcon,
} from "lucide-react";
import { LogoMark } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { Lesson } from "@/lib/tutorial";

const step =
  "inline-flex h-8 items-center gap-1.5 border border-border px-2.5 text-xs transition-colors hover:border-foreground/25 aria-disabled:pointer-events-none aria-disabled:opacity-40";

/** The lesson list with a tick on each passed lesson, and the previous and next links. */
export function LessonNav({
  lessons,
  current,
  passed,
}: {
  readonly lessons: readonly Lesson[];
  readonly current: Lesson;
  readonly passed: ReadonlySet<string>;
}) {
  const index = lessons.findIndex((lesson) => lesson.slug === current.slug);
  const previous = lessons[index - 1];
  const next = lessons[index + 1];
  return (
    <nav
      aria-label="Tutorial"
      className="flex items-center justify-between gap-3 border-b px-3 py-2"
    >
      <div className="flex min-w-0 items-center gap-3">
        <Link to="/" aria-label="Brick home" className="shrink-0">
          <LogoMark className="size-7" />
        </Link>
        <Popover>
          <PopoverTrigger
            className={`${step} max-w-[60vw] min-w-0`}
            aria-label="All lessons"
          >
            <ListIcon className="size-3.5 shrink-0" />
            <span className="truncate">
              {index + 1}. {current.title}
            </span>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 rounded-none p-1">
            <ol>
              {lessons.map((lesson, i) => (
                <li key={lesson.slug}>
                  <Link
                    to="/tutorial/$slug"
                    params={{ slug: lesson.slug }}
                    className="flex items-center gap-2 px-2 py-1.5 text-sm hover:bg-muted data-[current=true]:font-medium"
                    data-current={lesson.slug === current.slug}
                  >
                    <span className="w-5 shrink-0 text-right font-mono text-xs text-muted-foreground">
                      {i + 1}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      {lesson.title}
                    </span>
                    {passed.has(lesson.slug) && (
                      <CheckIcon
                        aria-label="Passed"
                        className="size-3.5 shrink-0 text-better"
                      />
                    )}
                  </Link>
                </li>
              ))}
            </ol>
            <a
              href="/docs/tutorial"
              className="mt-1 block border-t px-2 pt-2 pb-1 text-xs text-muted-foreground hover:text-foreground"
            >
              Prefer your own machine? Follow the written tutorial.
            </a>
          </PopoverContent>
        </Popover>
      </div>
      <span className="label hidden sm:block">
        {lessons.filter((lesson) => passed.has(lesson.slug)).length} of{" "}
        {lessons.length} done
      </span>
      <div className="flex items-center gap-2">
        {previous ? (
          <Link
            to="/tutorial/$slug"
            params={{ slug: previous.slug }}
            className={step}
          >
            <ArrowLeftIcon className="size-3.5" /> Previous
          </Link>
        ) : (
          <span aria-disabled className={step}>
            <ArrowLeftIcon className="size-3.5" /> Previous
          </span>
        )}
        {next ? (
          <Link
            to="/tutorial/$slug"
            params={{ slug: next.slug }}
            className={step}
          >
            Next <ArrowRightIcon className="size-3.5" />
          </Link>
        ) : (
          <span aria-disabled className={step}>
            Next <ArrowRightIcon className="size-3.5" />
          </span>
        )}
        <ThemeToggle />
      </div>
    </nav>
  );
}
