import * as React from "react";
import type { Lesson } from "@/lib/tutorial";
import type {
  CheckResult,
  Files,
  LearnerPath,
  Route,
} from "@/tutorial/protocol";
import { type Log, RuntimeError, TutorialRuntime } from "@/tutorial/runtime";
import { readStored, saveLesson, setLastVisited } from "@/tutorial/storage";

export type Status = "starting" | "ready" | "failed";

const sameFiles = (a: Files, b: Files) => {
  const keys = Object.keys(a) as LearnerPath[];
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => a[key] === b[key])
  );
};

/** After this long without typing, the app restarts with the new code. */
const idleMs = 700;
const maxLogs = 500;

/** Everything one lesson page holds: the learner's files, the running app and what it printed. */
export function useSession(lesson: Lesson) {
  const [files, setFiles] = React.useState<Files>(lesson.start);
  const [active, setActive] = React.useState<LearnerPath>(
    () => Object.keys(lesson.start)[0] as LearnerPath,
  );
  const [hydrated, setHydrated] = React.useState(false);
  const [status, setStatus] = React.useState<Status>("starting");
  const [routes, setRoutes] = React.useState<readonly Route[]>([]);
  const [error, setError] = React.useState<RuntimeError>();
  const [logs, setLogs] = React.useState<readonly Log[]>([]);
  const [results, setResults] = React.useState<readonly CheckResult[]>();
  const [checking, setChecking] = React.useState(false);
  const [passed, setPassed] = React.useState(false);

  const runtime = React.useRef<TutorialRuntime | undefined>(undefined);
  const generation = React.useRef(0);
  const loaded = React.useRef<Files | undefined>(undefined);
  // The files of the latest reload, still starting or done: an edit back to them needs no restart.
  const requested = React.useRef<Files | undefined>(undefined);
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const latestFiles = React.useRef(files);
  latestFiles.current = files;

  const getRuntime = () => (runtime.current ??= new TutorialRuntime());

  const reload = React.useCallback(async (next: Files): Promise<boolean> => {
    clearTimeout(timer.current);
    const mine = ++generation.current;
    requested.current = next;
    setStatus("starting");
    setError(undefined);
    setLogs([]);
    try {
      const started = await getRuntime().load(next);
      if (mine !== generation.current) return false;
      loaded.current = next;
      setRoutes(started);
      setStatus("ready");
      return true;
    } catch (caught) {
      if (mine !== generation.current) return false;
      loaded.current = undefined;
      setError(
        caught instanceof RuntimeError
          ? caught
          : new RuntimeError(String(caught), "start"),
      );
      setStatus("failed");
      return false;
    }
  }, []);

  // The learner's saved files and progress. They load after the first render, so the server and the browser render the same page.
  React.useEffect(() => {
    const saved = readStored().lessons[lesson.slug];
    if (saved?.files) {
      setFiles(saved.files);
      if (!(active in saved.files))
        setActive(Object.keys(saved.files)[0] as LearnerPath);
    }
    setPassed(Boolean(saved?.passed));
    setLastVisited(lesson.slug);
    setHydrated(true);
    const stop = getRuntime().onLog((log) =>
      setLogs((current) => [...current.slice(-(maxLogs - 1)), log]),
    );
    return () => {
      stop();
      // The latest timer and worker are the ones to stop.
      // oxlint-disable-next-line react-hooks/exhaustive-deps
      clearTimeout(timer.current);
      // oxlint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
      // oxlint-disable-next-line react-hooks/exhaustive-deps
      runtime.current?.dispose();
      runtime.current = undefined;
    };
    // Once per lesson: the page is keyed by its slug.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Save edits, and restart the app after the learner stops typing.
  React.useEffect(() => {
    if (!hydrated) return;
    saveLesson(lesson.slug, {
      files: sameFiles(files, lesson.start) ? undefined : files,
    });
    if (requested.current && sameFiles(requested.current, files)) return;
    timer.current = setTimeout(
      () => void reload(files),
      loaded.current || status !== "starting" ? idleMs : 0,
    );
    return () => clearTimeout(timer.current);
    // `status` only picks the first delay; it must not restart the timer.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [files, hydrated]);

  const edit = React.useCallback((path: LearnerPath, text: string) => {
    setResults(undefined);
    setFiles((current) =>
      current[path] === text ? current : { ...current, [path]: text },
    );
  }, []);

  const replaceFiles = (next: Files) => {
    setResults(undefined);
    setFiles(next);
    setActive((current) =>
      current in next ? current : (Object.keys(next)[0] as LearnerPath),
    );
  };

  const checkNow = async () => {
    setChecking(true);
    let mine: number | undefined;
    const ran = latestFiles.current;
    try {
      // A fresh app every time, so requests from the request pane or an earlier run cannot change the outcome.
      if (!(await reload(latestFiles.current))) return;
      mine = generation.current;
      const outcome = await getRuntime().check(lesson.checks);
      // The code changed meanwhile: these results are for code that is gone.
      if (mine !== generation.current || !sameFiles(ran, latestFiles.current))
        return;
      setResults(outcome);
      if (outcome.length > 0 && outcome.every((result) => result.ok)) {
        saveLesson(lesson.slug, { passed: true });
        setPassed(true);
      }
    } catch (caught) {
      if (mine !== undefined && mine !== generation.current) return;
      setResults([
        {
          title: "The checks could not run",
          ok: false,
          message: caught instanceof Error ? caught.message : String(caught),
        },
      ]);
    } finally {
      setChecking(false);
    }
  };

  return {
    files,
    active,
    setActive,
    edit,
    status,
    routes,
    error,
    logs,
    results,
    checking,
    passed,
    solutionShown: sameFiles(files, lesson.solution),
    run: () => reload(latestFiles.current),
    check: checkNow,
    send: (...args: Parameters<TutorialRuntime["fetch"]>) =>
      getRuntime().fetch(...args),
    reset: () => replaceFiles(lesson.start),
    showSolution: () => replaceFiles(lesson.solution),
  };
}
