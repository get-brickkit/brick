import { describe, expect, it } from "bun:test";
import { split, testFiles } from "./test-shard";

describe("test-shard", () => {
  it("finds the root test files, this one among them, and none of the worlds'", () => {
    const files = testFiles();
    expect(files).toContain("scripts/test-shard.test.ts");
    expect(files.some((file) => file.includes("-world/"))).toBe(false);
    expect(files.some((file) => file.includes("node_modules"))).toBe(false);
  });

  it("puts every file in exactly one shard, balanced by time", () => {
    const times = { a: 50, b: 40, c: 30, d: 20, e: 10 };
    const shards = split(["a", "b", "c", "d", "e", "new"], times, 2);
    expect(shards.flat().sort()).toEqual(["a", "b", "c", "d", "e", "new"]);
    // A new file counts as the median, 30: 50+30+10 and 40+30+20 are both 90.
    expect(shards).toEqual([
      ["a", "e", "new"],
      ["b", "c", "d"],
    ]);
  });
});
