import { expect, it } from "bun:test";
import { Html } from "@effect/ui/html";
import { HtmlScene } from "@effect/ui/html/testing";
import { Effect, Schema } from "effect";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../dashboard/ui";

const Probe = Html.component({
  name: "TableProbe",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  restore: false,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    Table(h).children(
      TableHeader(h).children(TableRow(h).children(TableHead(h).children("A"))),
      TableBody(h).children(TableRow(h).children(TableCell(h).children("1"))),
    ),
});

const elements = (node: any): any[] => [
  ...(node._tag === "Element" ? [node] : []),
  ...(node.children ?? []).flatMap(elements),
];

it("puts the scroll box around the table, and the rows straight inside it", () => {
  Effect.gen(function* () {
    const scene: any = yield* HtmlScene.make(Probe, {});
    const tags = elements(scene.root).map((node) => node.tag);
    expect(tags.slice(0, 3)).toEqual(["div", "table", "thead"]);
  }).pipe(Effect.scoped, Effect.runSync);
});
