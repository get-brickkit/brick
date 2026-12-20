// Throws when a code path the browser cannot serve is reached, naming the call.
export const unsupported = (name) => () => {
  throw new Error(`[brick-browser] ${name} is not available in the browser`);
};
