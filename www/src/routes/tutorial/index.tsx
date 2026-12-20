import { createFileRoute, redirect } from "@tanstack/react-router";
import { getLessons } from "@/lib/tutorial";
import { lastVisited } from "@/tutorial/storage";

// The first lesson, or the one the learner left off at. The server cannot know it, so it redirects to the first.
export const Route = createFileRoute("/tutorial/")({
  beforeLoad: () => {
    const lessons = getLessons();
    const slug =
      lessons.find((lesson) => lesson.slug === lastVisited())?.slug ??
      lessons[0]!.slug;
    throw redirect({ to: "/tutorial/$slug", params: { slug }, replace: true });
  },
});
