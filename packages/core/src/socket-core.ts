// The pipeline of this copy of core, for `@brickkit/sockets`: errors are read by the copy that made them, and a
// handler joins the transaction and the trace of the copy that runs it.
import {
  codeOf,
  failureOfCause,
  isDeclaredOrStandard,
  isRefusal,
  statusOf,
  toWireError,
} from "./errors";
import { publicOrigin } from "./cors";
import { onTransactionCommit } from "./events/transaction";
import { interruptAsFailure } from "./failures";
import { refuseIgnored, runGuard } from "./guard";
import { handler } from "./handler";
import { refuseInSocket } from "./sensitive";
import { startSocketSpan } from "./telemetry";
import { asRun } from "./told";

export const SOCKET_CORE = {
  asRun,
  codeOf,
  failureOfCause,
  handler,
  interruptAsFailure,
  isDeclaredOrStandard,
  isRefusal,
  onTransactionCommit,
  publicOrigin,
  refuseIgnored,
  refuseInSocket,
  runGuard,
  startSocketSpan,
  statusOf,
  toWireError,
};

/**
 * What a package makes and serves sockets with.
 *
 * For Brick's own packages: it can change in any release.
 */
export type SocketCore = typeof SOCKET_CORE;
