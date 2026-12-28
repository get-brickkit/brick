import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, PlayIcon, RotateCcwIcon } from "@/components/icons";
import * as React from "react";
import type { Lesson } from "@/lib/tutorial";
import { readStored } from "@/tutorial/storage";
import { Answer } from "./answer";
import { ChecksPanel } from "./checks-panel";
import { ConsolePanel } from "./console-panel";
import { Editor } from "./editor";
import { LessonNav } from "./lesson-nav";
import { LessonText } from "./lesson-text";
import { RequestPane } from "./request-pane";
import { useSession } from "./session";
import { Splitter } from "./splitter";

type Pane = "lesson" | "code" | "request";
const panes: readonly { id: Pane; label: string }[] = [
  { id: "lesson", label: "Lesson" },
  { id: "code", label: "Code" },
  { id: "request", label: "Request" },
];

const clamp = (share: number) => Math.min(0.8, Math.max(0.2, share));
const small =
  "inline-flex h-7 items-center gap-1.5 border border-border px-2 text-xs transition-colors hover:border-foreground/25 disabled:opacity-50";

export function Workspace({
  lesson,
  lessons,
}: {
  readonly lesson: Lesson;
  readonly lessons: readonly Lesson[];
}) {
  const session = useSession(lesson);
  const [pane, setPane] = React.useState<Pane>("lesson");
  const [bottom, setBottom] = React.useState<"request" | "console">("request");
  const [left, setLeft] = React.useState(0.38);
  const [top, setTop] = React.useState(0.58);
  const [passedSlugs, setPassedSlugs] = React.useState<ReadonlySet<string>>(
    new Set(),
  );

  // Read after the first render, so the server and the browser render the same page.
  React.useEffect(() => {
    const { lessons: stored } = readStored();
    // oxlint-disable-next-line react/set-state-in-effect
    setPassedSlugs(
      new Set(Object.keys(stored).filter((slug) => stored[slug]?.passed)),
    );
  }, []);
  const passed = React.useMemo(
    () =>
      session.passed ? new Set([...passedSlugs, lesson.slug]) : passedSlugs,
    [passedSlugs, session.passed, lesson.slug],
  );

  const index = lessons.findIndex(({ slug }) => slug === lesson.slug);
  const next = lessons[index + 1];
  const errorCount =
    session.logs.filter((log) => log.level === "error").length +
    (session.error ? 1 : 0);
  const files = Object.keys(session.files) as (keyof typeof session.files)[];
  const hidden = (wanted: Pane) => (pane === wanted ? "" : "max-lg:hidden");

  // A run that fails shows the error where the learner looks first.
  React.useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    if (session.status === "failed") setBottom("console");
  }, [session.status]);

  const statusLabel =
    session.status === "starting"
      ? "Starting…"
      : session.status === "ready"
        ? "Running"
        : "Error";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <LessonNav lessons={lessons} current={lesson} passed={passed} />
      <div
        role="tablist"
        aria-label="Pane"
        className="grid grid-cols-3 border-b lg:hidden"
      >
        {panes.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={pane === id}
            onClick={() => setPane(id)}
            className="py-2 text-sm text-muted-foreground aria-selected:bg-muted aria-selected:font-medium aria-selected:text-foreground"
          >
            {label}
          </button>
        ))}
      </div>
      <div
        className="grid min-h-0 flex-1 lg:grid-cols-[var(--left)_6px_minmax(0,1fr)]"
        style={{ "--left": `${left * 100}%` } as React.CSSProperties}
      >
        <section
          aria-label="Lesson"
          className={`flex min-h-0 min-w-0 flex-col ${hidden("lesson")}`}
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-8">
            <p className="label">Lesson {index + 1}</p>
            <h1 className="mt-2 text-3xl font-medium tracking-tight">
              {lesson.title}
            </h1>
            <div className="prose mt-5 max-w-none text-[15px]">
              <LessonText body={lesson.body} />
            </div>
            <Answer
              lesson={lesson}
              onUse={session.showSolution}
              used={session.solutionShown}
            />
          </div>
          <ChecksPanel
            results={session.results}
            running={session.checking}
            onRun={session.check}
            next={
              next ? (
                <Link
                  to="/tutorial/$slug"
                  params={{ slug: next.slug }}
                  className="home-button home-button-primary !min-h-8 !px-3 text-xs"
                >
                  Next lesson <ArrowRightIcon className="size-3" />
                </Link>
              ) : (
                <Link
                  to="/docs/$"
                  params={{ _splat: "tutorial" }}
                  className="home-button home-button-primary !min-h-8 !px-3 text-xs"
                >
                  Build it on your machine <ArrowRightIcon className="size-3" />
                </Link>
              )
            }
          />
        </section>
        <Splitter
          orientation="vertical"
          label="Resize the lesson"
          value={left}
          onMove={(share) => setLeft(clamp(share))}
          className="max-lg:hidden"
        />
        <div
          className={`flex min-h-0 min-w-0 flex-col lg:grid lg:grid-rows-[var(--top)_6px_minmax(0,1fr)] ${pane === "lesson" ? "max-lg:hidden" : ""}`}
          style={{ "--top": `${top * 100}%` } as React.CSSProperties}
        >
          <section
            aria-label="Code"
            className={`flex min-h-0 min-w-0 flex-1 flex-col ${hidden("code")}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-x-2 border-b pr-2">
              <div
                role="tablist"
                aria-label="Files"
                className="flex min-w-0 overflow-x-auto"
              >
                {files.map((path) => (
                  <button
                    key={path}
                    type="button"
                    role="tab"
                    aria-selected={session.active === path}
                    aria-label={
                      session.error?.file === path
                        ? `${path}, has an error`
                        : undefined
                    }
                    onClick={() => session.setActive(path)}
                    className="shrink-0 border-r px-3 py-2 font-mono text-xs text-muted-foreground aria-selected:bg-card aria-selected:text-foreground"
                  >
                    {path}
                    {session.error?.file === path && (
                      <span aria-hidden className="ml-1.5 text-worse">
                        •
                      </span>
                    )}
                  </button>
                ))}
              </div>
              <div className="flex shrink-0 items-center gap-2 py-1 max-sm:ml-2">
                <span
                  className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex"
                  data-testid="status"
                  data-status={session.status}
                >
                  <i
                    aria-hidden
                    className={`size-1.5 rounded-full ${session.status === "ready" ? "bg-better" : session.status === "failed" ? "bg-worse" : "bg-muted-foreground"}`}
                  />
                  {statusLabel}
                </span>
                <button
                  type="button"
                  className={small}
                  onClick={() => void session.run()}
                >
                  Run <PlayIcon className="size-3" />
                </button>
                <button
                  type="button"
                  className={small}
                  onClick={session.showSolution}
                  disabled={session.solutionShown}
                >
                  Show solution
                </button>
                <button type="button" className={small} onClick={session.reset}>
                  Reset <RotateCcwIcon className="size-3" />
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1">
              <Editor
                files={session.files}
                active={session.active}
                onChange={session.edit}
                onRun={() => void session.run()}
                error={session.error}
              />
            </div>
          </section>
          <Splitter
            orientation="horizontal"
            label="Resize the editor"
            value={top}
            onMove={(share) => setTop(clamp(share))}
            className="max-lg:hidden"
          />
          <section
            aria-label="Request"
            className={`flex min-h-0 min-w-0 flex-1 flex-col ${hidden("request")} lg:flex`}
          >
            <div
              role="tablist"
              aria-label="Request pane"
              className="flex border-b"
            >
              {(["request", "console"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={bottom === name}
                  aria-label={
                    name === "console" && errorCount > 0
                      ? `Console, ${errorCount} ${errorCount === 1 ? "error" : "errors"}`
                      : undefined
                  }
                  onClick={() => setBottom(name)}
                  className="px-3 py-2 text-xs text-muted-foreground aria-selected:bg-card aria-selected:text-foreground"
                >
                  {name === "request" ? "Request" : "Console"}
                  {name === "console" && errorCount > 0 && (
                    <span aria-hidden className="ml-1.5 text-worse">
                      {errorCount}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <div className="min-h-0 flex-1">
              <div className="h-full" hidden={bottom !== "request"}>
                <RequestPane
                  routes={session.routes}
                  // A request during a check run would change the app the checks read.
                  ready={session.status === "ready" && !session.checking}
                  send={session.send}
                />
              </div>
              <div className="h-full" hidden={bottom !== "console"}>
                <ConsolePanel logs={session.logs} error={session.error} />
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
