import { Link } from "@tanstack/react-router";

/** Every page can end up here, so it is in the main file: keep it free of libraries. */
export function NotFound() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start justify-center px-4 py-24">
      <h1 className="text-4xl font-medium tracking-tight sm:text-6xl">
        This page isn’t here.
      </h1>
      <p className="mt-5 text-lg text-muted-foreground">
        The address may be old, or have a typing mistake.
      </p>
      <p className="mt-8 flex flex-wrap gap-3">
        <Link
          to="/docs/$"
          params={{ _splat: "" }}
          className="home-button home-button-primary"
        >
          Open the docs
        </Link>
        <Link to="/" className="home-button home-button-secondary">
          Go to the start
        </Link>
      </p>
    </main>
  );
}
