import { createFileRoute, notFound } from "@tanstack/react-router";
import { Workspace } from "@/components/tutorial/workspace";
import { getLesson, getLessons } from "@/lib/tutorial";
import { socialMeta } from "@/lib/social";

export const Route = createFileRoute("/tutorial/$slug")({
  loader: ({ params }) => {
    const lesson = getLesson(params.slug);
    if (!lesson) throw notFound();
    return { slug: lesson.slug };
  },
  head: ({ loaderData }) => {
    const lesson = loaderData && getLesson(loaderData.slug);
    return {
      meta: lesson
        ? socialMeta({
            title: `${lesson.title}: Brick tutorial`,
            description: lesson.description,
            path: `/tutorial/${lesson.slug}`,
          })
        : [],
    };
  },
  component: Lesson,
});

function Lesson() {
  const { slug } = Route.useLoaderData();
  const lesson = getLesson(slug)!;
  // Keyed by slug, so moving to the next lesson starts a fresh worker.
  return <Workspace key={slug} lesson={lesson} lessons={getLessons()} />;
}
