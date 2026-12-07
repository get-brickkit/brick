import { createTestSuite } from "@workflow/world-testing";
import { expect, test } from "vitest";
import { UPSTREAM_PARTS } from "./world-contract.js";

test("the upstream parts run every suite createTestSuite runs, once", () => {
  const upstream = [
    ...createTestSuite.toString().matchAll(/(\w+)\(\w+\);/g),
  ].map((call) => call[1]);
  const parts = UPSTREAM_PARTS.flat().map((suite) => suite.name);
  expect(upstream.length).toBeGreaterThan(0);
  expect(parts.toSorted()).toEqual([...upstream, "eventLimit"].toSorted());
});
