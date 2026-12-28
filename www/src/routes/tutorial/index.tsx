import {
  createFileRoute,
  Link,
  redirect,
  useNavigate,
} from "@tanstack/react-router";
import * as React from "react";
import { getLessons } from "@/lib/tutorial";
import { lastVisited } from "@/tutorial/storage";

/** The lesson the learner left off at, or the first one. Only the browser knows. */
function nextLesson() {
  const lessons = getLessons();
  const last = lastVisited();
  return lessons.find((lesson) => lesson.slug === last) ?? lessons[0]!;
}

export const Route = createFileRoute("/tutorial/")({
  // A click on a link goes straight to the lesson, which the hover has loaded.
  beforeLoad: () => {
    if (typeof window === "undefined") return;
    throw redirect({
      to: "/tutorial/$slug",
      params: { slug: nextLesson().slug },
    });
  },
  head: () => ({
    meta: [{ title: "Brick tutorial" }, { name: "robots", content: "noindex" }],
  }),
  component: TutorialIndex,
});

// Who opens the address itself gets this page from the server, which cannot
// know the lesson, so the browser moves on to it. Without JavaScript the link
// to the first lesson stays.
function TutorialIndex() {
  const first = getLessons()[0]!;
  const navigate = useNavigate();
  React.useEffect(() => {
    void navigate({
      to: "/tutorial/$slug",
      params: { slug: nextLesson().slug },
      replace: true,
    });
  }, [navigate]);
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
