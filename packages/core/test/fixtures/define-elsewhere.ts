import { schedule } from "../../../schedules/src";
import * as Brick from "../../src";

// try/finally keeps this file's frame on the stack: a tail call would drop it.

/** Defines on `service` from this file, so a test can collide across files. */
export function defineActionElsewhere(service: any, config: any) {
  try {
    return service.action(config);
  } finally {
  }
}

/** Defines a service from this file, so a test can collide across files. */
export function defineServiceElsewhere(name: string) {
  try {
    return Brick.Service(name);
  } finally {
  }
}

/** Defines a listener or a schedule on `service` from this file, so a test can collide across files. */
export function definePartElsewhere(
  service: any,
  kind: "listener" | "schedule",
  config: any,
) {
  try {
    return kind === "listener"
      ? service.listener(config)
      : schedule(service, config);
  } finally {
  }
}
