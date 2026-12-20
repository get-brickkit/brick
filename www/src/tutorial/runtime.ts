import type {
  CheckResult,
  ErrorPhase,
  Files,
  FromWorker,
  LearnerPath,
  LogLevel,
  Route,
  ToWorker,
} from "./protocol";

/** A failure the page shows: where it happened and in which file and line. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly phase: ErrorPhase,
    readonly file?: LearnerPath,
    readonly line?: number,
  ) {
    super(message);
  }
}

export interface Response {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly ms: number;
}

export interface Log {
  readonly level: LogLevel;
  readonly message: string;
}

const workerUrl = "/tutorial-runtime/worker.js";

type Without<T> = T extends unknown ? Omit<T, "id"> : never;
type Answer = Exclude<FromWorker, { type: "ready" | "log" }>;

/**
 * Owns the Web Worker that runs the learner's app. Every `load` starts a fresh
 * worker, so schedules, event delivery and the in-memory database of the old
 * app die with it.
 */
export class TutorialRuntime {
  #worker: Worker | undefined;
  #next = 0;
  #pending = new Map<number, (answer: Answer) => void>();
  #logs = new Set<(log: Log) => void>();

  onLog(listener: (log: Log) => void): () => void {
    this.#logs.add(listener);
    return () => this.#logs.delete(listener);
  }

  /** Start the app with `files`. Rejects with a `RuntimeError` that names the file and line. */
  async load(files: Files): Promise<readonly Route[]> {
    this.dispose();
    const worker = new Worker(workerUrl, { type: "module" });
    this.#worker = worker;
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === "log") {
        for (const listener of this.#logs) listener(data);
      } else if (data.type !== "ready") this.#pending.get(data.id)?.(data);
    };
    worker.onerror = (event) => {
      for (const resolve of this.#pending.values())
        resolve({
          id: 0,
          type: "error",
          phase: "start",
          message: event.message || "The tutorial worker failed to start.",
        });
    };
    const answer = await this.#call({ type: "load", files });
    if (answer.type === "loaded") return answer.routes;
    throw this.#error(answer);
  }

  async fetch(
    method: string,
    path: string,
    headers: Readonly<Record<string, string>>,
    body?: string,
  ): Promise<Response> {
    const answer = await this.#call({
      type: "fetch",
      method,
      path,
      headers,
      body,
    });
    if (answer.type === "response") return answer;
    throw this.#error(answer);
  }

  async check(checks: string): Promise<readonly CheckResult[]> {
    const answer = await this.#call({ type: "check", checks });
    if (answer.type === "checked") return answer.results;
    throw this.#error(answer);
  }

  /** Stop the worker. The runtime can `load` again afterwards. */
  dispose(): void {
    this.#worker?.terminate();
    this.#worker = undefined;
    for (const resolve of this.#pending.values())
      resolve({
        id: 0,
        type: "error",
        phase: "fetch",
        message: "The app was stopped.",
      });
    this.#pending.clear();
  }

  #call(message: Without<ToWorker>): Promise<Answer> {
    const worker = this.#worker;
    if (!worker)
      return Promise.reject(
        new RuntimeError("Nothing is loaded yet.", "fetch"),
      );
    return new Promise((resolve) => {
      const id = ++this.#next;
      this.#pending.set(id, (answer) => {
        this.#pending.delete(id);
        resolve(answer);
      });
      worker.postMessage({ ...message, id });
    });
  }

  #error(answer: Answer): RuntimeError {
    if (answer.type !== "error")
      return new RuntimeError("The worker answered out of order.", "fetch");
    return new RuntimeError(
      answer.message,
      answer.phase,
      answer.file,
      answer.line,
    );
  }
}
