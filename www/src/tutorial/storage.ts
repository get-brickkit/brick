import type { Files } from "./protocol";

const key = "brick.tutorial.v1";

export interface LessonProgress {
  /** The learner's files, only when they differ from the start files. */
  files?: Files;
  passed?: true;
}
export interface Stored {
  lessons: Record<string, LessonProgress>;
}

export function readStored(): Stored {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(key) ?? "null",
    ) as Stored | null;
    return parsed &&
      typeof parsed.lessons === "object" &&
      parsed.lessons !== null
      ? parsed
      : { lessons: {} };
  } catch {
    return { lessons: {} };
  }
}

/** Merge `change` into one lesson's progress. An empty progress is removed. */
export function saveLesson(
  slug: string,
  change: Partial<LessonProgress>,
): void {
  const stored = readStored();
  const next = { ...stored.lessons[slug], ...change };
  if (next.files === undefined) delete next.files;
  if (next.files === undefined && !next.passed) delete stored.lessons[slug];
  else stored.lessons[slug] = next;
  try {
    localStorage.setItem(key, JSON.stringify(stored));
  } catch {
    // A full or blocked store only costs the learner their saved progress.
  }
}

export function lastVisited(): string | undefined {
  try {
    return localStorage.getItem(`${key}.last`) ?? undefined;
  } catch {
    return undefined;
  }
}

export function setLastVisited(slug: string): void {
  try {
    localStorage.setItem(`${key}.last`, slug);
  } catch {
    // see saveLesson
  }
}
