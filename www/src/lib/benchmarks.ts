import run from "./benchmarks.json";

export { run };

export type VariantId = keyof typeof run.variants;
/** The median, the lowest and the highest round. */
export type Range = [median: number, low: number, high: number];

/** The frameworks of the charts. Brick runs without its request log there, as the others have none. */
export const frameworks: { name: string; bun: VariantId; aot: VariantId }[] = [
  { name: "Brick", bun: "brick-quiet", aot: "brick-quiet-aot" },
  { name: "Hono", bun: "hono", aot: "hono-aot" },
  { name: "Elysia 1.4", bun: "elysia1", aot: "elysia1-aot" },
  { name: "Elysia 2 RC", bun: "elysia2", aot: "elysia2-aot" },
  { name: "Hyper", bun: "hyper", aot: "hyper-aot" },
];

/** Every variant of the run, for the tables. */
export const variants: { id: VariantId; name: string }[] = [
  { id: "brick-quiet", name: "Brick" },
  { id: "brick", name: "Brick, with its request log" },
  { id: "brick-quiet-aot", name: "Brick, AOT" },
  { id: "hono", name: "Hono" },
  { id: "hono-aot", name: "Hono, AOT" },
  { id: "elysia1", name: "Elysia 1.4" },
  { id: "elysia1-aot", name: "Elysia 1.4, AOT" },
  { id: "elysia2", name: "Elysia 2 RC" },
  { id: "elysia2-aot", name: "Elysia 2 RC, AOT" },
  { id: "hyper", name: "Hyper" },
  { id: "hyper-aot", name: "Hyper, AOT" },
  { id: "hyper-plugin", name: "Hyper, validateResponses()" },
];

export const routes = [
  { id: "echo", name: "Echo", work: "Validate two parameters. No database." },
  {
    id: "invalid",
    name: "Refuse",
    work: "Answer a request with a bad parameter.",
  },
  { id: "me", name: "Session", work: "Look up who is signed in." },
  {
    id: "post",
    name: "Read one",
    work: "One post and its author, for a random id.",
  },
  { id: "list", name: "Read 50", work: "50 posts and their authors." },
  {
    id: "create",
    name: "Create",
    work: "Look up the session, then insert two rows in a transaction.",
  },
] as const;

type Variant = {
  cpu: Record<string, Range>;
  rps: Record<string, Range>;
  p50: Record<string, Range>;
  p99: Record<string, Range>;
  /** CPU at the fixed rate, in percent of one core. */
  busy: Record<string, Range>;
  start: Range;
  memory: number;
};
export const resultOf = (id: VariantId) =>
  (run.variants as unknown as Record<string, Variant>)[id]!;

/** Medians this close to the best one share the win, also when their rounds do not overlap. */
const CLOSE = 0.03;

/**
 * Where the lowest result is, with every result that the run cannot tell from it: their rounds overlap,
 * or the medians are within 3%. Empty when that is more than half of them, as nobody won then.
 */
export function winnersOf(ranges: Range[]): number[] {
  const best = ranges.reduce((a, b) =>
    b[0] < a[0] || (b[0] === a[0] && b[2] > a[2]) ? b : a,
  );
  const winners = ranges.flatMap(([median, low], index) =>
    low <= best[2] || median <= best[0] * (1 + CLOSE) ? [index] : [],
  );
  return winners.length > ranges.length / 2 ? [] : winners;
}
