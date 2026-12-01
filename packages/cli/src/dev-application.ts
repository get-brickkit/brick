import { Effect } from "effect";
import { loadCore } from "./core";
import { importEntry } from "./app-entry";
import { isBrickApp } from "./app-guard";
import { writeAppContract } from "./client-contract-file";
import { sendToSupervisor, type WorkerOptions } from "./dev-protocol";
import { attempt, detach } from "./lifecycle";
import { printBanner, serve } from "./serve";
import { buildAppWorkflows } from "./workflows";

type DevApplicationOptions = Omit<WorkerOptions, "entry" | "telemetry"> & {
  entry?: string;
};

/**
 * The app `brick dev` runs: the entry's default-exported app, else one with
 * the registered services. Its own dashboard option is ignored: `brick dev`
 * serves the dev dashboard.
 */
export const devApplication = (options: DevApplicationOptions) =>
  Effect.gen(function* () {
    const exported = options.entry
      ? yield* attempt(() => importEntry(options.entry!, { run: true }))
      : undefined;
    if (isBrickApp(exported) && options.prefix !== undefined) {
      console.warn(
        `[Brick-TS] Ignoring prefix ${options.prefix}: exported BrickApp prefix ${exported.definition.prefix} takes precedence.`,
      );
    }
    if (options.clientOutput) {
      if (!isBrickApp(exported) || !options.entry)
        return yield* Effect.fail(
          new Error(
            "Brick: client generation requires a default-exported BrickApp.",
          ),
        );
      yield* attempt(() =>
        writeAppContract(exported, options.entry!, options.clientOutput!),
      );
      void sendToSupervisor({ type: "brick:contract-ready" });
    }
    const app = isBrickApp(exported)
      ? exported
      : loadCore().brick({ prefix: options.prefix });
    yield* attempt(() => buildAppWorkflows(app, { reuse: true }));
    yield* serve(app, { port: options.port, dashboard: false });
    printBanner(app, { label: "Development", port: options.port });
    return app;
  });

/** `devApplication` for a caller that shuts the app down itself. */
export async function startDevApplication(options: DevApplicationOptions) {
  return (await detach(devApplication(options))).value;
}
