import { marketingPages, socialMeta } from "@/lib/social";
import { createFileRoute } from "@tanstack/react-router";
import { ExampleCard } from "@/components/examples/example-card";
import { getExamples } from "@/lib/examples";

export const Route = createFileRoute("/examples/")({
  loader: () => getExamples(),
  head: () => ({
    meta: socialMeta({ ...marketingPages["/examples"], path: "/examples" }),
  }),
  component: Examples,
});

function Examples() {
  const examples = Route.useLoaderData();
  return (
    <main className="py-14 sm:py-20">
      <header className="mb-14 max-w-3xl">
        <h1 className="text-5xl font-medium tracking-tight text-balance sm:text-7xl">
          Real apps.
          <br />
          Real service graphs.
        </h1>
        <p className="mt-6 max-w-xl text-lg text-muted-foreground">
          Every example is runnable in this repository. See what it uses and how
          it works before you clone it.
        </p>
      </header>
      {examples.length === 0 && (
        <p className="text-lg text-muted-foreground">
          Examples are coming soon.
        </p>
      )}
      <section
        aria-label="Examples"
        className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3"
      >
        {examples.map((example) => (
          <ExampleCard key={example.slug} example={example} />
        ))}
      </section>
    </main>
  );
}
