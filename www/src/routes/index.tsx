import { Link, createFileRoute } from "@tanstack/react-router";
import { Fragment, type ReactNode } from "react";

import { BrickWall } from "@/components/brick-wall";
import { CopyPrompt } from "@/components/copy-prompt";
import { PageIndex } from "@/components/page-index";
import { DitherCanvas, type Field } from "@/components/pixel-field";
import { RequestDemo } from "@/components/request-demo";
import { SourceCode } from "@/components/source-code";
import { StartCommand } from "@/components/start-command";
import {
  agentPrompt,
  parts,
  questions,
  results,
  sponsorTiers,
} from "@/lib/landing-content";
import {
  actionSnippet,
  tableSnippet,
  workflowSnippet,
  type LandingSnippet,
} from "@/lib/landing-source";
import { site } from "@/lib/site";

const sections = [
  { id: "function", label: "One function" },
  { id: "tables", label: "Tables" },
  { id: "long-jobs", label: "Long jobs" },
  { id: "batteries", label: "Batteries" },
  { id: "dashboard", label: "Dashboard" },
  { id: "agents", label: "Agents" },
  { id: "questions", label: "Questions" },
  { id: "sponsors", label: "Sponsors" },
];

export const Route = createFileRoute("/")({
  head: () => ({
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "WebSite",
              "@id": `${site.url}/#website`,
              name: site.name,
              alternateName: "BrickKit",
              url: `${site.url}/`,
              description: site.description,
            },
            {
              "@type": "SoftwareApplication",
              "@id": `${site.url}/#software`,
              name: site.name,
              description: site.description,
              url: `${site.url}/`,
              applicationCategory: "DeveloperApplication",
              operatingSystem: "Linux, macOS, Windows",
              softwareVersion: site.version,
              offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
              sameAs: [site.repo],
            },
            {
              "@type": "SoftwareSourceCode",
              "@id": `${site.url}/#source`,
              name: site.name,
              description: site.description,
              codeRepository: site.repo,
              programmingLanguage: "TypeScript",
              runtimePlatform: "Bun",
              license: "https://opensource.org/licenses/MIT",
              version: site.version,
              targetProduct: { "@id": `${site.url}/#software` },
            },
          ],
        }),
      },
    ],
  }),
  component: Home,
});

// Light from the top right corner, gone before the headline.
const heroField: Field = (x, y) =>
  Math.exp(-(((x - 0.92) / 0.55) ** 2) - (y / 0.4) ** 2) * 0.85;

function Start({ from }: { from: string }) {
  return (
    <div className="home-start">
      <p>
        <Link
          to="/docs/$"
          params={{ _splat: "quickstart" }}
          className="home-button home-button-primary"
          data-umami-event={`${from}-quickstart`}
        >
          Get started
        </Link>
        <Link to="/changelog">v{site.version}, MIT licensed</Link>
      </p>
      <StartCommand from={from} />
    </div>
  );
}

function Code({ snippet, label }: { snippet: LandingSnippet; label: string }) {
  return (
    <div
      className="home-code-box"
      role="region"
      aria-label={label}
      tabIndex={0}
    >
      <SourceCode code={snippet.code} lang="ts" />
    </div>
  );
}

/** What it does, in words, beside the few lines that do it. */
function Pair({
  id,
  title,
  docs,
  code,
  children,
}: {
  id: string;
  title: string;
  docs: { slug: string; label: string };
  code: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="home-pair">
      <div>
        <h2>{title}</h2>
        {children}
        <Link to="/docs/$" params={{ _splat: docs.slug }} className="home-more">
          {docs.label}
        </Link>
      </div>
      {code}
    </section>
  );
}

function Home() {
  return (
    <main id="top" className="brick-landing">
      <div className="home-top">
        <section className="home-hero">
          <DitherCanvas field={heroField} className="hero-dither" />
          <h1>Write a function. Get a backend.</h1>
          <p>
            Brick is an open source TypeScript framework, built on{" "}
            <a href="https://effect.website">Effect</a> and{" "}
            <a href="https://bun.sh">Bun</a>.
          </p>
          <Start from="hero" />
        </section>
        <BrickWall />
      </div>

      <div className="home-body">
        <PageIndex sections={sections} />
        <div>
          <section id="function">
            <h2 className="home-statement">
              You write one function.{" "}
              <span>
                Brick makes the route, checks the input, writes the API docs and
                gives your front end a typed client.
              </span>
            </h2>
            <div className="home-one">
              <Code snippet={actionSnippet} label="One action" />
              <ul>
                {results.map((result) => (
                  <li key={result.name}>
                    <span>{result.name}</span>
                    <code>{result.shown}</code>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <Pair
            id="tables"
            title="A table is already an API."
            docs={{ slug: "resources-and-crud", label: "Tables in the docs" }}
            code={<Code snippet={tableSnippet} label="An API from a table" />}
          >
            <p>
              Point Brick at a Drizzle table and get eight routes, such as list,
              create, update and delete. You choose each field that people may
              read or change. The rest stays hidden.
            </p>
          </Pair>

          <Pair
            id="long-jobs"
            title="Wait three days. Survive a restart."
            docs={{ slug: "workflows", label: "Workflows in the docs" }}
            code={<Code snippet={workflowSnippet} label="A workflow" />}
          >
            <p>
              Write a long job as one function. Brick keeps its place in your
              database, so a restart does not lose it.
            </p>
          </Pair>

          <section id="batteries">
            <h2 className="home-statement">
              Batteries included.{" "}
              <span>The parts every backend needs, made to fit together.</span>
            </h2>
            <ul className="wall">
              {parts.map((part) => (
                <li key={part.name}>
                  <Link to="/docs/$" params={{ _splat: part.docs }}>
                    <part.icon aria-hidden="true" />
                    <h3>{part.name}</h3>
                    <p>{part.text}</p>
                  </Link>
                </li>
              ))}
            </ul>
          </section>

          <section id="dashboard">
            <h2 className="home-statement">
              See every request while you build.{" "}
              <span>
                The dashboard starts with your app. Send a request and open it,
                to see its queries, its logs and what went wrong.
              </span>
            </h2>
            <RequestDemo />
            <Link
              to="/docs/$"
              params={{ _splat: "dashboard" }}
              className="home-more"
            >
              The full dashboard in the docs
            </Link>
          </section>

          <section id="agents">
            <h2 className="home-statement">
              Or let your agent lay the bricks.{" "}
              <span>
                Paste one prompt. Your agent makes the project, reads the docs
                and watches the dashboard. Then it asks what you want to build.
              </span>
            </h2>
            <CopyPrompt prompt={agentPrompt} />
          </section>

          <section id="questions">
            <h2>Questions</h2>
            <div className="home-questions">
              {questions.map(({ ask, answer }) => (
                <details key={ask}>
                  <summary>{ask}</summary>
                  <p>{answer}</p>
                </details>
              ))}
            </div>
          </section>

          <section id="sponsors">
            <h2 className="home-statement">
              This wall has room for your logo.{" "}
              <span>
                Brick is free and MIT licensed. Sponsors pay for the time that
                goes into fixes, docs and new features.
              </span>
            </h2>
            <ul className="sponsor-wall">
              {sponsorTiers.map(({ size, label, price, sponsors }) => (
                <Fragment key={size}>
                  {sponsors.map((sponsor) => (
                    <li key={sponsor.url} data-size={size}>
                      <a
                        href={sponsor.url}
                        target="_blank"
                        rel="noreferrer sponsored"
                      >
                        <img src={sponsor.logo} alt={sponsor.name} />
                      </a>
                    </li>
                  ))}
                  <li data-size={size}>
                    <a
                      href={site.sponsor}
                      target="_blank"
                      rel="noreferrer"
                      className="sponsor-open"
                      data-umami-event="sponsor-click"
                      data-umami-event-location="landing-slot"
                    >
                      <span>{label}</span>
                      <span>${price} a month</span>
                    </a>
                  </li>
                </Fragment>
              ))}
            </ul>
            <a
              href={site.sponsor}
              target="_blank"
              rel="noreferrer"
              className="home-button home-button-primary sponsor-button"
              data-umami-event="sponsor-click"
              data-umami-event-location="landing"
            >
              Sponsor on GitHub
            </a>
          </section>

          <section className="home-end">
            <h2>Lay the first brick.</h2>
            <Start from="end" />
          </section>
        </div>
      </div>
    </main>
  );
}
