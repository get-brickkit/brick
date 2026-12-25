/**
 * Where copies of Brick in one process keep what they share, by `Symbol.for`
 * names: `globalThis`. An executable holds its values under one plain name, as a
 * computed name on `globalThis` makes the compiler keep every API of Bun.
 */
export const shared: Record<symbol, unknown> =
  typeof BRICK_COMPILED === "undefined"
    ? (globalThis as Record<symbol, unknown>)
    : ((globalThis as { __brickkit?: Record<symbol, unknown> }).__brickkit ??=
        {});
