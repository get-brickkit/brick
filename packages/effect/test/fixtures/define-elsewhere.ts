import { defineService } from "../../src";

// try/finally keeps this file's frame on the stack: a tail call would drop it.

/** Defines a service from this file, so a test can collide across files. */
export function defineServiceElsewhere(name: string) {
  try {
    return defineService(name);
  } finally {
  }
}
