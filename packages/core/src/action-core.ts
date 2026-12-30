// The pipeline of this copy of core, for a package that makes an action: the service that this copy made
// knows its errors and its storage handles, which the copy the package is installed on may not.
import { createAction, invalid, runStages, stagesOf } from "./action";
import { payloadTooLarge, readCapped } from "./body-limit";
import { inCall } from "./context";
import {
  BadRequest,
  BrickError,
  Conflict,
  Unauthorized,
  normalizeFailures,
} from "./errors";
import { failureLog, logLineOf } from "./failures";
import { requireStorage, storageKey } from "./storage";
import { recordWebhook } from "./telemetry";

export const ACTION_CORE = {
  BadRequest,
  BrickError,
  Conflict,
  Unauthorized,
  createAction,
  failureLog,
  inCall,
  invalid,
  logLineOf,
  normalizeFailures,
  payloadTooLarge,
  readCapped,
  recordWebhook,
  requireStorage,
  runStages,
  stagesOf,
  storageKey,
};

/**
 * What a package makes an action with.
 *
 * For Brick's own packages: it can change in any release.
 */
export type ActionCore = typeof ACTION_CORE;
