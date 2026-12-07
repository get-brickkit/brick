import { Link } from "@tanstack/react-router";
import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import * as React from "react";
import type { ReactNode } from "react";

import { SourceCode } from "@/components/source-code";
import { trackEvent } from "@/lib/analytics";
import { useCopy } from "@/lib/clipboard";
import type { Demo, Pane, Result, Shots } from "@/lib/landing-content";

export function SectionHeading({
  label,
  title,
  children,
}: {
  label: string;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="home-section-heading">
      <div>
        <p className="course-mark label">
          <span aria-hidden="true" className="flex">
            <i />
            <i />
            <i />
          </span>
          {label}
        </p>
        <h2>{title}</h2>
      </div>
      {children && <div className="section-description">{children}</div>}
    </div>
  );
}

/** A file's code under a title bar. The body scrolls sideways on a narrow screen. */
export function CodeWindow({
  file,
  code,
  lang = "ts",
  children,
}: {
  file: string;
  code: string;
  lang?: string;
  children?: ReactNode;
}) {
  return (
    <figure className="demo-window">
      <figcaption className="demo-window-bar">
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <p>{file}</p>
        {children}
      </figcaption>
      <div
        className="demo-code"
        role="region"
        aria-label={`Code of ${file}`}
        tabIndex={0}
      >
        <SourceCode code={code} lang={lang} />
      </div>
    </figure>
  );
}

/** Output of a run. `$ ` starts a command, `# ` a note, anything else is output. */
export function Terminal({ text }: { text: string }) {
  return (
    <figure className="demo-window demo-terminal">
      <figcaption className="demo-window-bar">
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <p>terminal</p>
      </figcaption>
      <pre role="region" aria-label="Terminal output" tabIndex={0}>
        <code>
          {text.split("\n").map((line, i) => {
            if (line.startsWith("$ "))
              return (
                <span key={i} className="t-cmd">
                  <span className="t-prompt">$ </span>
                  {line.slice(2)}
                  {"\n"}
                </span>
              );
            if (line.startsWith("# "))
              return (
                <span key={i} className="t-note">
                  {line}
                  {"\n"}
                </span>
              );
            return (
              <span key={i} className="t-out">
                {line}
                {"\n"}
              </span>
            );
          })}
        </code>
      </pre>
    </figure>
  );
}

/** Screenshots of the real dashboard, one per theme, with tabs when there are several. */
export function ShotTabs({ shots }: Pick<Shots, "shots">) {
  const [active, setActive] = React.useState(0);
  return (
    <figure className="demo-window demo-shots">
      <figcaption className="demo-window-bar">
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        {shots.length > 1 ? (
          <div
            role="tablist"
            aria-label="Dashboard views"
            className="shot-tabs"
          >
            {shots.map((shot, i) => (
              <button
                key={shot.id}
                type="button"
                role="tab"
                id={`shot-tab-${shot.id}`}
                aria-selected={active === i}
                aria-controls={`shot-panel-${shot.id}`}
                onClick={() => setActive(i)}
              >
                {shot.label}
              </button>
            ))}
          </div>
        ) : (
          <p>{shots[0]!.label}</p>
        )}
      </figcaption>
      {shots.map((shot, i) => (
        <div
          key={shot.id}
          role="tabpanel"
          id={`shot-panel-${shot.id}`}
          aria-labelledby={shots.length > 1 ? `shot-tab-${shot.id}` : undefined}
          hidden={active !== i}
        >
          {(["light", "dark"] as const).map((theme) => (
            <img
              key={theme}
              src={`/home/${shot.id}-${theme}.webp`}
              alt={shot.alt}
              width={shot.width}
              height={shot.height}
              loading="lazy"
              decoding="async"
              className={
                theme === "light" ? "block dark:hidden" : "hidden dark:block"
              }
            />
          ))}
        </div>
      ))}
    </figure>
  );
}

function PaneView({ pane }: { pane: Pane }) {
  return pane.kind === "ts" ? (
    <CodeWindow file={pane.snippet.file} code={pane.snippet.code} />
  ) : (
    <CodeWindow file={pane.file} code={pane.code} lang="bash" />
  );
}

function ResultView({ result }: { result: Result }) {
  return result.kind === "terminal" ? (
    <Terminal text={result.text} />
  ) : (
    <ShotTabs shots={result.shots} />
  );
}

/** One claim as the heading, the code that does it, and what that code produces. */
export function DemoSection({ demo }: { demo: Demo }) {
  return (
    <section id={demo.id} className="home-section">
      <SectionHeading label={demo.label} title={demo.title}>
        <p>{demo.text}</p>
        <Link
          to="/docs/$"
          params={{ _splat: demo.docs.slug }}
          className="demo-docs-link"
        >
          {demo.docs.label}
        </Link>
      </SectionHeading>
      <div className="demo">
        <div className="demo-col">
          {demo.panes.map((pane, i) => (
            <PaneView key={i} pane={pane} />
          ))}
        </div>
        <div className="demo-col">
          {demo.results.map((result, i) => (
            <ResultView key={i} result={result} />
          ))}
        </div>
      </div>
    </section>
  );
}

/** A prompt to paste into a coding agent, with a copy button. */
export function CopyPrompt({ prompt }: { prompt: string }) {
  const text = React.useRef<HTMLPreElement>(null);
  const { status, copy } = useCopy(prompt, text);
  return (
    <figure className="demo-window demo-prompt">
      <figcaption className="demo-window-bar">
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <p>prompt</p>
        <button
          type="button"
          className="demo-copy"
          aria-live="polite"
          onClick={() =>
            void copy().then((ok) => {
              if (ok) trackEvent("copy-agent-prompt");
            })
          }
        >
          {status === "copied" ? (
            <CheckIcon className="size-3.5" aria-hidden="true" />
          ) : status === "failed" ? (
            <XIcon className="size-3.5" aria-hidden="true" />
          ) : (
            <CopyIcon className="size-3.5" aria-hidden="true" />
          )}
          {status === "copied"
            ? "Copied"
            : status === "failed"
              ? "Copy failed, press Ctrl+C"
              : "Copy prompt"}
        </button>
      </figcaption>
      <pre ref={text} role="region" aria-label="Agent prompt" tabIndex={0}>
        {prompt}
      </pre>
    </figure>
  );
}
