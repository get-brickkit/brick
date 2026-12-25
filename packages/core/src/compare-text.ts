/** By code unit. `localeCompare` would keep the collation data of every language in a compiled executable. */
export const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;
