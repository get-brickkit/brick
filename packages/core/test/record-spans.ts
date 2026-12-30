/**
 * Turns the recorder on for the apps made until the returned function is called, as `brick dev` does: by listening
 * for their spans. In a test: `onTestFinished(recordSpans())`.
 */
export function recordSpans(): () => void {
  // The name `GLOBAL_SYMBOL.spanListeners`, written out so that this file imports no copy of core.
  const key = Symbol.for("brickkit.core.telemetry.listeners");
  const globals = globalThis as unknown as Record<symbol, Set<() => void>>;
  const listeners = (globals[key] ??= new Set());
  const listener = () => {};
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
