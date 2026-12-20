import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { getLessons } from "@/lib/tutorial";
import { lastVisited } from "@/tutorial/storage";

export const Route = createFileRoute("/tutorial/")({
  head: () => ({
    meta: [{ title: "Brick tutorial" }, { name: "robots", content: "noindex" }],
  }),
  component: TutorialIndex,
});

// The server cannot know which lesson the learner left off at, so the browser
// moves on to it. Without JavaScript the link to the first lesson stays.
function TutorialIndex() {
  const lessons = getLessons();
  const first = lessons[0]!;
  const navigate = useNavigate();
  React.useEffect(() => {
    const slug = lessons.some((lesson) => lesson.slug === lastVisited())
      ? lastVisited()!
      : first.slug;
    void navigate({ to: "/tutorial/$slug", params: { slug }, replace: true });
  }, [navigate, lessons, first.slug]);
  return (
    <main className="frame py-14">
      <h1 className="text-3xl font-medium tracking-tight">Brick tutorial</h1>
      <p className="mt-4 text-muted-foreground">
        Build an API in your browser, one lesson at a time.
      </p>
      <Link
        to="/tutorial/$slug"
        params={{ slug: first.slug }}
        className="home-button home-button-primary mt-6"
      >
        Start with {first.title}
      </Link>
    </main>
  );
}
