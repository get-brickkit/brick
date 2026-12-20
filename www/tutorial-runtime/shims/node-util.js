const show = (value) => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};
export const inspect = Object.assign((value) => show(value), {
  custom: Symbol.for("nodejs.util.inspect.custom"),
});
export const formatWithOptions = (_options, ...args) =>
  args.map(show).join(" ");
export default { inspect, formatWithOptions };
