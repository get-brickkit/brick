// Preload for the worker in tutorial.test.ts: a browser has no `process` and no `Buffer`, so the worker must bring its own.
Reflect.deleteProperty(globalThis, "process");
Reflect.deleteProperty(globalThis, "Buffer");
