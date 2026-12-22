import { Effect } from "effect";
import { importEntry } from "./app-entry";
import { isBrickApp } from "./app-guard";
import { writeAppContract } from "./client-contract-file";
import { sendToSupervisor, type WorkerOptions } from "./dev-protocol";
import { attempt, detach } from "./lifecycle";
import { printBanner, serve } from "./serve";

type DevApplicationOptions = Omit<WorkerOptions, "telemetry">;

/**
 * The app `brick dev` runs: the app its entry exports. Its own dashboard
 * option is ignored: `brick dev` serves the dev dashboard.
 */
export const devApplication = (options: DevApplicationOptions) =>
  Effect.gen(function* () {
    const exported = yield* attempt(() => importEntry(options.entry));
    if (!isBrickApp(exported))
      return yield* Effect.fail(
        new Error(
          "Brick: the entry module must export an app made with Brick.App(), as its default export or as `app`.",
        ),
      );
    if (options.clientOutput) {
      yield* attempt(() =>
        writeAppContract(exported, options.entry, options.clientOutput!),
      );
      void sendToSupervisor({ type: "brick:contract-ready" });
    }
    yield* serve(exported, { port: options.port, dashboard: false });
    printBanner(exported, { label: "Development", port: options.port });
    return exported;
  });

/** `devApplication` for a caller that shuts the app down itself. */
export async function startDevApplication(options: DevApplicationOptions) {
  return (await detach(devApplication(options))).value;
}
