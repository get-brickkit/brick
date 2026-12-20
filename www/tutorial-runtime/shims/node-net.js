export const isIPv4 = (s) =>
  /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split(".").every((n) => +n <= 255);
export const isIPv6 = (s) => s.includes(":") && /^[0-9a-fA-F:.]+$/.test(s);
