// Enough POSIX path for module-load-time calls; file storage and plugins never run here.
export const sep = "/";
export const join = (...parts) =>
  parts.filter(Boolean).join("/").replace(/\/+/g, "/");
export const resolve = (...parts) => join(...parts);
export const dirname = (p) => p.replace(/\/[^/]*\/?$/, "") || "/";
export const basename = (p) => p.replace(/\/$/, "").split("/").pop();
export const isAbsolute = (p) => p.startsWith("/");
export const relative = (from, to) =>
  to.startsWith(from) ? to.slice(from.length).replace(/^\//, "") : to;
export default { sep, join, resolve, dirname, basename, isAbsolute, relative };
