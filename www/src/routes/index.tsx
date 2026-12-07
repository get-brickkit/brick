import { Link, createFileRoute } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";

import { BrickSingle } from "@/components/brick-art";
import {
  CodeWindow,
  CopyPrompt,
  DemoSection,
  SectionHeading,
  Terminal,
} from "@/components/home-demo";
import { InstallCommand } from "@/components/install-command";
import { DitherCanvas, type Field } from "@/components/pixel-field";
import {
  agentPrompt,
  agentResult,
  demos,
  heroMakes,
  platform,
} from "@/lib/landing-content";
import { heroSnippet } from "@/lib/landing-source";
import { site } from "@/lib/site";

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

// A warm horizon behind the code window that fades out under the headline.
const heroField: Field = (x, y) =>
  Math.exp(-(((y - 0.5) / 0.26) ** 2)) * (0.25 + 0.75 * x ** 1.4);

function Home() {
  return (
    <main id="top" className="brick-landing">
      <section className="brick-hero">
        <DitherCanvas field={heroField} className="hero-dither" />
        <div className="hero-copy">
          <a
            href={`${site.repo}/releases`}
            target="_blank"
            rel="noreferrer"
            data-umami-event="github-click"
            data-umami-event-location="hero-release"
            className="hero-release"
          >
            Brick v{site.version}, open source
          </a>
          <h1>The backend framework for Effect.</h1>
          <p className="hero-description">
            Write actions, tables and events in TypeScript. Brick serves the
            HTTP API, the OpenAPI document, a typed client, MCP tools and a dev
            dashboard from the same code, on Bun.
          </p>
          <div className="hero-actions">
            <Link
              to="/docs/$"
              params={{ _splat: "tutorial" }}
              className="home-button home-button-primary"
              data-umami-event="hero-tutorial"
            >
              Start the tutorial
            </Link>
            <a
              href="#agent-prompt"
              className="home-button home-button-secondary"
              data-umami-event="hero-agent-prompt"
            >
              Build it with your agent
            </a>
          </div>
        </div>
        <div className="hero-window">
          <CodeWindow file={heroSnippet.file} code={heroSnippet.code} />
          <ul
            className="hero-makes"
            aria-label="What Brick makes from this file"
          >
            {heroMakes.map((item) => (
              <li key={item.what}>
                <code>{item.what}</code>
                <span>{item.result}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <ul className="platform-strip" aria-label="Built on and works with">
        {platform.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>

      {demos.map((demo) => (
        <DemoSection key={demo.id} demo={demo} />
      ))}

      <section id="agent-prompt" className="home-section">
        <SectionHeading label="Agents" title="Hand it to your agent.">
          <p>
            Brick ships a skill that matches your installed version, its docs as
            Markdown, and an MCP server in the dashboard. Paste the prompt into
            your coding agent and it reads those, builds the first action and
            connects to the dashboard.
          </p>
          <Link
            to="/docs/$"
            params={{ _splat: "for-ai-agents" }}
            className="demo-docs-link"
          >
            For AI agents
          </Link>
        </SectionHeading>
        <div className="demo">
          <div className="demo-col">
            <CopyPrompt prompt={agentPrompt} />
          </div>
          <div className="demo-col">
            <Terminal text={agentResult} />
          </div>
        </div>
      </section>

      <section className="home-final">
        <BrickSingle className="final-brick" />
        <h2>Get started.</h2>
        <ol className="final-steps">
          <li>
            <span>Install</span>
            <InstallCommand className="home-install" />
          </li>
          <li>
            <span>Paste the prompt into your agent</span>
            <a href="#agent-prompt" className="capability-link">
              Copy the prompt
              <ArrowRightIcon className="size-3.5" aria-hidden="true" />
            </a>
          </li>
          <li>
            <span>Run</span>
            <InstallCommand
              className="home-install"
              command="bunx brick dev src/app.ts"
            />
          </li>
        </ol>
        <div className="hero-actions">
          <Link
            to="/docs/$"
            params={{ _splat: "tutorial" }}
            className="home-button home-button-primary"
          >
            Read the tutorial
          </Link>
          <a
            href={site.repo}
            target="_blank"
            rel="noreferrer"
            data-umami-event="github-click"
            data-umami-event-location="final"
            className="home-button home-button-secondary"
          >
            Explore the source
          </a>
        </div>
      </section>
    </main>
  );
}
