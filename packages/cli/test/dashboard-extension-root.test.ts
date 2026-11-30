import { afterEach, describe, expect, it } from "bun:test";
import { Html } from "@effect/ui/html";
import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { Effect, Schema } from "effect";
import { loadedExtension, setLoadedExtension } from "../dashboard/extension";
import { Root } from "../dashboard/root";

/** An extension's root: wraps the dashboard, which it places from its `children` slot. */
const WrappingRoot = Html.component({
  name: "WrappingRoot",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  slots: ["children"],
  restore: false,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.div.children(h.slots.children),
});

/** Every node of the tree, the children of a mounted component included. */
const walk = (node: any): any[] => [
  node,
  ...(node.children ?? []).flatMap(walk),
];

describe("an extension's root", () => {
  const before = loadedExtension();
  afterEach(() => setLoadedExtension(before));

  it("says it failed and still gives the dashboard", () => {
    setLoadedExtension({ roots: [WrappingRoot as never] });
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene: any = yield* HtmlScene.make(Root, {
            route: { _tag: "Requests", params: {} },
          } as never);
          scene.childFailure(WrappingRoot, "root-0", new Error("boom"));
          expect(Locator.textOf(scene.root)).toContain(
            "Dashboard extension: root failed",
          );
          expect(
            walk(scene.root).some(
              (node) => node._tag === "Child" && node.key === "shell",
            ),
          ).toBe(true);
        }),
      ),
    );
  });
});
