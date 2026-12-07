import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { type Example, exampleStats } from "@/lib/examples";

export function ExampleCard({ example }: { readonly example: Example }) {
  const stats = exampleStats(example);
  return (
    <Link
      to="/examples/$slug"
      params={{ slug: example.slug }}
      onClick={() => trackEvent("example-open", { slug: example.slug })}
      className="group flex flex-col rounded-lg border bg-card p-6 transition-colors hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <div className="flex items-start justify-between gap-4">
        <h2 className="text-2xl font-medium tracking-tight transition-colors group-hover:text-gopher">
          {example.title}
        </h2>
        <ArrowUpRightIcon className="mt-1 size-5 shrink-0 transition-colors group-hover:text-gopher" />
      </div>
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
      <ul className="mt-5 space-y-1.5 text-sm text-muted-foreground">
        {example.features.slice(0, 3).map((feature) => (
          <li key={feature}>— {feature}</li>
        ))}
      </ul>
      <p className="mt-5 flex items-center justify-between gap-3 border-t pt-4 text-xs text-muted-foreground">
        <span>
          {stats.services} services, {stats.actions} actions, {stats.tables}{" "}
          tables
        </span>
        {example.demo && <span className="text-gopher-ink">Live demo</span>}
      </p>
    </Link>
  );
}
