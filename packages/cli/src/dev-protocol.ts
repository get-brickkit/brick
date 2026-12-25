import { statSync } from "node:fs";
import type * as Brick from "@brickkit/core";
import type {
  ArchitectureSchema,
  SerializedError,
  TelemetryRecord,
  WorkerErrorPhase,
} from "./dashboard-protocol";

const SEND_TIMEOUT_MS = 1000;

/*
 * What `brick dev`'s supervisor and its worker process agree on: the options
 * the worker starts with, and the messages it sends back over IPC.
 */

/** The worker's one argument, as JSON. */
export interface WorkerOptions {
  /** Absolute path of the app entry. */
  entry: string;
  port: number;
  /** Absolute path of the browser contract to write before serving. */
  clientOutput?: string;
  /** The supervisor serves the dashboard, so the worker reports its spans. */
  telemetry: boolean;
}

/** Messages the dev worker sends to the supervisor over the IPC channel. */
export type WorkerMessage =
  | { type: "brick:telemetry"; records: TelemetryRecord[] }
  | { type: "brick:error"; phase: WorkerErrorPhase; error: SerializedError }
  | { type: "brick:architecture"; architecture: ArchitectureSchema }
  | { type: "brick:api-documents"; documents: Brick.ApiDocument[] }
  | {
      type: "brick:inspector";
      /** The loopback port the workflow runs and the schedules listen on. */
      port: number;
      /** Whether it serves the workflow runs, not only the schedules. */
      workflows: boolean;
      /** What the dashboard sends with each request to prove who it is. */
      token: string;
    }
  | {
      type: "brick:documentation";
      /** The app's `documentation` option; absent when it has none. */
      documentation?: Brick.DocumentationOptions;
    }
  /** The local files the entry imports, for the supervisor to watch, each with its change time (`mtimeMs`) when the worker read it. */
  | { type: "brick:dependencies"; files: Record<string, number> }
  /** The browser contract is written; the frontend may start. */
  | { type: "brick:contract-ready" };

/** When a file last changed, or 0 when it is not there. */
export const changedAt = (file: string) =>
  statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** Resolves once the message is written, or after a short timeout if the channel is gone. */
export function sendToSupervisor(message: WorkerMessage): Promise<void> {
  if (!process.send) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, SEND_TIMEOUT_MS);
    try {
      process.send!(message, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}
