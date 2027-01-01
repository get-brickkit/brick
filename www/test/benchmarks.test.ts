import { expect, test } from "bun:test";
import { winnersOf } from "../src/lib/benchmarks";

test("one clear winner", () => {
  expect(
    winnersOf([
      [10, 9, 11],
      [5, 4, 6],
      [20, 19, 21],
    ]),
  ).toEqual([1]);
});

test("a result whose rounds overlap the winner's shares the win", () => {
  expect(
    winnersOf([
      [5, 4, 6],
      [7, 6, 8],
      [20, 19, 21],
      [30, 29, 31],
    ]),
  ).toEqual([0, 1]);
});

test("a result within 3% shares the win", () => {
  expect(
    winnersOf([
      [100, 100, 100],
      [103, 103, 103],
      [104, 104, 104],
      [200, 200, 200],
    ]),
  ).toEqual([0, 1]);
});

test("nobody wins when more than half are tied", () => {
  expect(
    winnersOf([
      [5, 4, 6],
      [5, 4, 6],
      [20, 19, 21],
    ]),
  ).toEqual([]);
});
