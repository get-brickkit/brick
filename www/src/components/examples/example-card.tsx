import { Link } from "@tanstack/react-router";
import { trackEvent } from "@/lib/analytics";
import type { Example } from "@/lib/examples";

export function ExampleCard({ example }: { readonly example: Example }) {
  return (
    <Link
      to="/examples/$slug"
      params={{ slug: example.slug }}
      onClick={() => trackEvent("example-open", { slug: example.slug })}
      className="group flex flex-col rounded-lg border bg-card p-6 transition-colors hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <h2 className="text-2xl font-medium tracking-tight transition-colors group-hover:text-gopher">
        {example.title}
      </h2>
      <p className="mt-3 flex-1 leading-relaxed text-muted-foreground">
        {example.description}
      </p>
      <ul className="mt-5 flex flex-wrap gap-2">
        {example.tags.map((tag) => (
          <li key={tag} className="border border-border px-2 py-1 text-xs">
            {tag}
          </li>
        ))}
      </ul>
    </Link>
  );
}
