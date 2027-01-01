import { Cause, Effect } from "effect";
import { architectureOf } from "./app-guard";
import type * as Brick from "@brickkit/core";
import { inspector } from "./dev-inspector";
import { stopAllEvents } from "./protocol";
import { devApplication } from "./dev-application";
import type { WorkerErrorPhase } from "./dashboard-protocol";
import {
  changedAt,
  sendToSupervisor,
  type WorkerOptions,
} from "./dev-protocol";
import { reportWorkerError, workerTelemetry } from "./dev-telemetry";
import { attempt, interruptOn, onProcess } from "./lifecycle";

const options: WorkerOptions = JSON.parse(process.argv[2]!);
const { telemetry } = options;
let startupComplete = false;
let reported = false;

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function reportOnce(phase: WorkerErrorPhase, error: unknown) {
  if (!telemetry || reported) return;
  reported = true;
  await reportWorkerError(phase, error);
}

async function exitAfterFailure(phase: WorkerErrorPhase, error: unknown) {
  await reportOnce(phase, error);
  console.error(error);
  process.exit(1);
}

// A reload stops this process. Deliveries cut off would stay claimed, and wait
// a minute (claimTimeoutMs) before the next process takes them. Stop every
// started hub: an event emitted while the entry still loads starts one.
const stopEvents = Effect.addFinalizer(() =>
  attempt(() => Promise.race([stopAllEvents(), Bun.sleep(3000)])).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        console.error(
          `[Brick-TS] Could not stop the events: ${message(Cause.squash(cause))}`,
        ),
      ),
    ),
  ),
);

// Scan local imports so dependencies outside the app directory are watched too.
const scanDependencies = Effect.gen(function* () {
  const files: Record<string, number> = {};
  yield* attempt(() =>
    Bun.build({
      entrypoints: [options.entry],
      target: "bun",
      packages: "external",
      plugins: [
        {
          name: "brick:dependencies",
          setup(build) {
            build.onLoad({ filter: /./ }, (args) => {
              files[args.path] = changedAt(args.path);
              return undefined;
            });
          },
        },
      ],
    }),
  ).pipe(
    // Awaited: a build error ends this process, and the list must arrive first.
    Effect.ensuring(
      Effect.promise(() =>
        sendToSupervisor({ type: "brick:dependencies", files }),
      ),
    ),
  );
});

const reportStarted = (app: Brick.App) =>
  Effect.gen(function* () {
    void sendToSupervisor({
      type: "brick:architecture",
      architecture: architectureOf(app),
    });
    void sendToSupervisor({
      type: "brick:documentation",
      documentation: app.definition.documentation,
    });
    void app.referenceDocuments().then(
      (documents) =>
        sendToSupervisor({ type: "brick:api-documents", documents }),
      (error: unknown) =>
        console.warn(
          `[Brick-TS] Could not load the API documents: ${message(error)}`,
        ),
    );
    yield* Effect.forkScoped(
      inspector(app).pipe(
        Effect.flatMap((started) =>
          started
            ? Effect.promise(() =>
                sendToSupervisor({
                  type: "brick:inspector",
                  port: started.port,
                  workflows: started.workflows,
                  token: started.token,
                }),
              )
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            console.warn(
              `[Brick-TS] Could not start the workflow runs and schedules: ${message(Cause.squash(cause))}`,
            ),
          ),
        ),
      ),
    );
    if (!app.definition.telemetry)
      console.warn(
        "[Brick-TS] The dashboard shows no requests: the app sets { telemetry: false } in Brick.App().",
      );
  });

const program = Effect.gen(function* () {
  const supervised = process.connected && typeof process.send === "function";
  yield* interruptOn(["SIGTERM", supervised ? "disconnect" : "SIGINT"]);
  // The terminal also signals the supervisor, which sends SIGTERM and waits for us.
  if (supervised) yield* onProcess("SIGINT", () => {});
  yield* stopEvents;

  if (telemetry) {
    yield* workerTelemetry;
    // Failures before the app is listening are startup failures, not crashes.
    yield* onProcess("uncaughtException", (error) => {
      void exitAfterFailure(startupComplete ? "uncaught" : "startup", error);
    });
    yield* onProcess("unhandledRejection", (reason) => {
      void exitAfterFailure(
        startupComplete ? "unhandled-rejection" : "startup",
        reason,
      );
    });
  }

  yield* scanDependencies;

  const app = yield* devApplication(options).pipe(
    // A throw from Brick.App() is a defect, not a failure; report both.
    Effect.tapCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.void
        : attempt(() => reportOnce("startup", Cause.squash(cause))),
    ),
  );
  startupComplete = true;
  if (telemetry) yield* reportStarted(app);
  yield* Effect.never;
});

const exit = await Effect.runPromiseExit(Effect.scoped(program));
if (exit._tag === "Failure" && !Cause.hasInterrupts(exit.cause)) {
  console.error(Cause.pretty(exit.cause));
  process.exit(1);
}
