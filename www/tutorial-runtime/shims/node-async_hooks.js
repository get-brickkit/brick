// telemetry.ts only calls run() around one synchronous fiber step, so a stack is exact there.
export class AsyncLocalStorage {
  #store;
  getStore() {
    return this.#store;
  }
  run(store, fn, ...args) {
    const previous = this.#store;
    this.#store = store;
    try {
      return fn(...args);
    } finally {
      this.#store = previous;
    }
  }
}
