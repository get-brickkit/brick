#!/usr/bin/env bun
import { Cause, Effect, Exit } from "effect";
import { CliError } from "effect/cli";
import { Printed, runCli } from "./cli";
import { ConfigError } from "./config";

const exit = await Effect.runPromiseExit(
  Effect.scoped(runCli(process.argv.slice(2))),
);

if (Exit.isFailure(exit)) {
  // A signal ended the command and its finalizers have run.
  if (Cause.hasInterruptsOnly(exit.cause)) process.exit(0);
  const error = Cause.squash(exit.cause);
  // The command line already printed what was wrong with its own input.
  if (CliError.isCliError(error) || error instanceof Printed) process.exit(1);
  // A config error already names the file and key; a stack adds nothing.
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  console.error(`Fatal error: ${Cause.pretty(exit.cause)}`);
  process.exit(1);
}

// The command is done: `dev`, `start` and `worker` never get here. A timer, pool
// or client the app opened when it was imported would keep the process alive.
// Nothing to flush: Bun's `console.log`, which prints every result, returns once
// the pipe took it all. Waiting on `process.stdout.end` hangs when the app logs.
process.exit(0);
