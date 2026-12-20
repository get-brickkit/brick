/** Messages between the tutorial page and the worker that runs the learner's app. */

/** A path inside the learner's project. The entry is always `src/app.ts`. */
export type LearnerPath = `src/${string}.ts`;
export type Files = Readonly<Record<LearnerPath, string>>;

/** A route the learner's app serves, read from its `/openapi.json`. */
export interface Route {
  readonly method: string;
  readonly path: string;
  readonly summary?: string;
  /** An example JSON body, made from the route's request schema. */
  readonly body?: unknown;
}

export type CheckResult =
  | { readonly title: string; readonly ok: true }
  | { readonly title: string; readonly ok: false; readonly message: string };

export type ErrorPhase = "transpile" | "evaluate" | "start" | "fetch" | "check";

export type LogLevel = "log" | "info" | "warn" | "error";

export type ToWorker =
  | { readonly id: number; readonly type: "load"; readonly files: Files }
  | {
      readonly id: number;
      readonly type: "fetch";
      readonly method: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
    }
  | { readonly id: number; readonly type: "check"; readonly checks: string };

export type FromWorker =
  | { readonly type: "ready" }
  | {
      readonly id: number;
      readonly type: "loaded";
      readonly routes: readonly Route[];
    }
  | {
      readonly id: number;
      readonly type: "response";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
      readonly ms: number;
    }
  | {
      readonly id: number;
      readonly type: "checked";
      readonly results: readonly CheckResult[];
    }
  | {
      readonly id: number;
      readonly type: "error";
      readonly phase: ErrorPhase;
      readonly file?: LearnerPath;
      readonly line?: number;
      readonly message: string;
    }
  | {
      readonly type: "log";
      readonly level: LogLevel;
      readonly message: string;
    };
