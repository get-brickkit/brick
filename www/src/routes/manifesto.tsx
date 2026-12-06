import { Link, createFileRoute } from "@tanstack/react-router";
import { InstallCommand } from "@/components/install-command";
import { ManifestoDiagram } from "@/components/manifesto-diagram";
import { manifesto } from "@/lib/manifesto";
import { marketingPages, socialMeta } from "@/lib/social";
import { site } from "@/lib/site";

export const Route = createFileRoute("/manifesto")({
  head: () => ({
    meta: socialMeta({
      ...marketingPages["/manifesto"],
      path: "/manifesto",
    }),
  }),
  component: Manifesto,
});

// Odd segments between backticks are code.
function WithCode({ text }: { text: string }) {
  return text
    .split("`")
    .map((part, i) =>
      i % 2 ? <code key={i}>{part}</code> : <span key={i}>{part}</span>,
    );
}

function Manifesto() {
  const [first, second] = manifesto.title;
  return (
    <main className="manifesto-page">
      <header className="manifesto-intro">
        <h1>
          <span className="block">{first}</span>
          <span className="block">{second}</span>
        </h1>
        <p className="manifesto-lead">{manifesto.subtitle}</p>
        <ul className="manifesto-tags" aria-label="What Brick covers">
          {manifesto.tags.map((tag) => (
            <li key={tag}>{tag}</li>
          ))}
        </ul>
        <ManifestoDiagram />
      </header>

      <nav className="manifesto-toc" aria-label="Contents">
        <ol>
          {manifesto.beliefs.map((belief, i) => (
            <li key={belief.id}>
              <a href={`#${belief.id}`}>
                <span>{String(i + 1).padStart(2, "0")}</span>
                {belief.title}
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <div className="manifesto-list">
        {manifesto.beliefs.map((belief) => (
          <section key={belief.id} id={belief.id}>
            <h2>{belief.title}</h2>
            <p>
              <WithCode text={belief.text} />
            </p>
          </section>
        ))}
      </div>

      <footer className="manifesto-sign">
        <h2>{manifesto.closing.title}</h2>
        <p className="section-description">{manifesto.closing.text}</p>
        <div className="hero-actions">
          <Link
            to="/docs/$"
            params={{ _splat: "quickstart" }}
            className="home-button home-button-primary"
          >
            Get started
          </Link>
          <a
            href={site.repo}
            target="_blank"
            rel="noreferrer"
            data-umami-event="github-click"
            data-umami-event-location="manifesto"
            className="home-button home-button-secondary"
          >
            View GitHub
          </a>
        </div>
        <InstallCommand className="home-install" />
        <p className="manifesto-signature">{manifesto.signature}</p>
      </footer>
    </main>
  );
}
