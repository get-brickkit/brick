import { expect, test } from "bun:test";
import { lineDiff } from "../src/tutorial/diff";

const show = (before: string, after: string) =>
  lineDiff(before, after).map(
    (line) =>
      `${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}${line.text}`,
  );

test("a changed line is removed, then added", () => {
  expect(show("a\nb\nc\n", "a\nB\nc\n")).toEqual([" a", "-b", "+B", " c"]);
});

test("lines added at the end and removed at the start", () => {
  expect(show("x\na", "a\nb\nc")).toEqual(["-x", " a", "+b", "+c"]);
});

test("a new file is all added", () => {
  expect(show("", "a\nb")).toEqual(["+a", "+b"]);
});
