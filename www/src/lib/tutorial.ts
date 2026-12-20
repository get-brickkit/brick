import type { Files, LearnerPath } from "@/tutorial/protocol";

export interface Lesson {
  /** `first-service` for the folder `01-first-service`: the URL is `/tutorial/first-service`. */
  readonly slug: string;
  readonly order: number;
  readonly title: string;
  readonly description: string;
  /** The lesson text in Markdown: the concept, then `## Assignment`. */
  readonly body: string;
  /** The files the editor opens with. */
  readonly start: Files;
  /** The answer. It has the same paths as `start`, and may add files. */
  readonly solution: Files;
  /** The source of `checks.ts`. It runs in the worker. */
  readonly checks: string;
}

const folder = /content\/tutorial\/(\d+)-([^/]+)\/(.+)$/;

function frontmatter(text: string): {
  title: string;
  description: string;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match)
    throw new Error(
      "A lesson needs frontmatter with a title and a description",
    );
  const field = (name: string) => {
    const value = new RegExp(`^${name}:\\s*(.+)$`, "m")
      .exec(match[1]!)?.[1]
      ?.trim();
    if (!value) throw new Error(`A lesson needs a ${name} in its frontmatter`);
    return value.replace(/^(["'])(.*)\1$/, "$2");
  };
  return {
    title: field("title"),
    description: field("description"),
    body: match[2]!.trim(),
  };
}

/**
 * Lessons from the raw text of every file under `content/tutorial`, keyed by
 * path. The path of a file is what follows `content/tutorial/NN-slug/`.
 */
export function parseLessons(raw: Readonly<Record<string, string>>): Lesson[] {
  const byFolder = new Map<
    string,
    { order: number; slug: string; files: Record<string, string> }
  >();
  for (const [key, text] of Object.entries(raw)) {
    const match = folder.exec(key.replaceAll("\\", "/"));
    if (!match) continue;
    const [, order, slug, file] = match as unknown as [
      string,
      string,
      string,
      string,
    ];
    const entry = byFolder.get(`${order}-${slug}`) ?? {
      order: Number(order),
      slug,
      files: {},
    };
    entry.files[file] = text;
    byFolder.set(`${order}-${slug}`, entry);
  }
  const part = (
    files: Record<string, string>,
    dir: "start" | "solution",
  ): Files =>
    Object.fromEntries(
      Object.entries(files)
        .filter(([file]) => file.startsWith(`${dir}/`))
        .map(([file, text]) => [
          file.slice(dir.length + 1) as LearnerPath,
          text,
        ]),
    );
  return [...byFolder.values()]
    .sort((a, b) => a.order - b.order)
    .map(({ order, slug, files }) => {
      const { title, description, body } = frontmatter(
        files["lesson.md"] ?? "",
      );
      return {
        slug,
        order,
        title,
        description,
        body,
        start: part(files, "start"),
        solution: part(files, "solution"),
        checks: files["checks.ts"] ?? "",
      };
    });
}

let lessons: readonly Lesson[] | undefined;

/** Every lesson, in order. The files are read at build time. */
export function getLessons(): readonly Lesson[] {
  lessons ??= parseLessons(
    import.meta.glob(
      [
        "/content/tutorial/*/lesson.md",
        "/content/tutorial/*/checks.ts",
        "/content/tutorial/*/{start,solution}/**/*.ts",
      ],
      { query: "?raw", import: "default", eager: true },
    ),
  );
  return lessons;
}

export function getLesson(slug: string): Lesson | undefined {
  return getLessons().find((lesson) => lesson.slug === slug);
}
