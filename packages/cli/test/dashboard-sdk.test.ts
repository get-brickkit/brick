import { describe, expect, it } from "bun:test";
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { Effect, Schema } from "effect";
import { Segmented } from "../dashboard/components/segmented";
import {
  Button,
  Checkbox,
  Select,
  UiCheckbox,
  UiSegmentedControl,
  UiSelect,
} from "../dashboard/ui";
import { existsSync } from "node:fs";
import { sharedModules } from "../scripts/shared-modules";

const Message = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  Clicked: {},
  Toggled: {},
});

/** One of each base component, reporting what the person did. */
const Host = Html.component({
  name: "SdkHost",
  model: Schema.Struct({
    picked: Schema.String,
    clicks: Schema.Number,
    toggles: Schema.Number,
  }),
  message: Message,
}).make({
  init: () => ({ picked: "", clicks: 0, toggles: 0 }),
  update: ($, message) =>
    Message.match(message, {
      Picked: ({ value }) => $.evolve({ picked: value }),
      Clicked: () => $.evolve({ clicks: (n) => n + 1 }),
      Toggled: () => $.evolve({ toggles: (n) => n + 1 }),
    }),
  view: (h, model) =>
    h.div.children(
      Segmented(h, {
        key: "range",
        label: "Range",
        value: "1h",
        items: [
          { value: "1h", label: "1 hour" },
          { value: "24h", label: "24 hours", dot: "live" },
        ],
        onPick: (value) => Message.Picked({ value }),
      }),
      Select(h, {
        label: "Language",
        value: "js",
        items: [
          { value: "js", label: "JavaScript" },
          { value: "go", label: "Go" },
        ],
        onChange: (value) =>
          value === null ? undefined : Message.Picked({ value }),
      }),
      Checkbox(h, "x").on("checkedchange", () => Message.Toggled()),
      Button(h, { variant: "outline" })
        .on("click", Message.Clicked())
        .children("Go"),
      h.output(`${model.picked}|${model.clicks}|${model.toggles}`),
    ),
});

const run = (test: (s: any) => void) =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        test(yield* HtmlScene.make(Host, {}));
      }),
    ),
  );

describe("base components on UI SDK's web components", () => {
  it("draws a segmented control of items, and reports a pick but not a clear", () =>
    run((s) => {
      expect(s.all(Locator.tag("ui-segmented-control-item")).length).toBe(2);
      s.fireElement(
        UiSegmentedControl,
        Locator.tag("ui-segmented-control"),
        "valuechange",
        { value: "24h" },
      )
        .expect(Locator.tag("output"))
        .toHaveText("24h|0|0");
      s.fireElement(
        UiSegmentedControl,
        Locator.tag("ui-segmented-control"),
        "valuechange",
        { value: null },
      )
        .expectIgnored()
        .expect(Locator.tag("output"))
        .toHaveText("24h|0|0");
    }));

  it("draws a select over its items and reports the one chosen", () =>
    run((s) => {
      expect(s.all(Locator.tag("ui-select-item")).length).toBe(2);
      expect(s.get(Locator.tag("ui-select")).props.value).toBe("js");
      s.fireElement(UiSelect, Locator.tag("ui-select"), "valuechange", {
        value: "go",
      })
        .expect(Locator.tag("output"))
        .toHaveText("go|0|0");
    }));

  it("keeps a button's own click on the native button inside ui-button", () =>
    run((s) => {
      const button = s.get(Locator.tag("ui-button"));
      expect(button.children.some((child: any) => child.tag === "button")).toBe(
        true,
      );
      s.click(HtmlLocator.role("button", { name: "Go" }))
        .expect(Locator.tag("output"))
        .toHaveText("|1|0");
    }));

  it("reports a checkbox change", () =>
    run((s) => {
      s.fireElement(UiCheckbox, Locator.tag("ui-checkbox"), "checkedchange", {
        value: true,
      })
        .expect(Locator.tag("output"))
        .toHaveText("|0|1");
    }));
});

describe("shared modules", () => {
  const specifiers = sharedModules().map((module) => module.specifier);

  it("hands extensions the dashboard's UI SDK, so an element is defined once", () => {
    expect(specifiers).toContain("@ui-sdk/web");
    expect(specifiers).toContain("@ui-sdk/web/dialog");
    expect(specifiers).toContain("@ui-sdk/web/select");
    expect(specifiers).toContain("@ui-sdk/web/waterfall");
    expect(specifiers).toContain("@ui-sdk/core");
    expect(specifiers).toContain("@ui-sdk/core/dialog");
  });

  it("leaves out the manifest, the stylesheet and the test helpers", () => {
    expect(
      specifiers.filter((name) => name.startsWith("@ui-sdk/")),
    ).not.toEqual([]);
    for (const name of [
      "@ui-sdk/web/package.json",
      "@ui-sdk/core/package.json",
      "@ui-sdk/core/testing",
      "@ui-sdk/core/web.css",
    ])
      expect(specifiers).not.toContain(name);
  });

  it("gives each its own file, which no other module shares even when case is ignored", () => {
    const files = sharedModules().map((module) => module.file.toLowerCase());
    expect(new Set(files).size).toBe(files.length);
  });
});

describe("the kit's types", () => {
  const types = new URL("../dist/dashboard.d.ts", import.meta.url);

  // `dist/dashboard.d.ts` leaves these imports in place, so a project that
  // types against `@brickkit/cli/dashboard` needs each one installed.
  it.skipIf(!existsSync(types))(
    "import only packages the CLI depends on or asks for as peers",
    async () => {
      const manifest = await Bun.file(
        new URL("../package.json", import.meta.url),
      ).json();
      const declared = new Set([
        ...Object.keys(manifest.dependencies),
        ...Object.keys(manifest.peerDependencies),
        manifest.name,
      ]);
      const imported = new Set(
        [
          ...(await Bun.file(types).text()).matchAll(
            /(?:from|import\()\s*"(@[^/"]+\/[^/"]+|[^@/"][^/"]*)/g,
          ),
        ].map((match) => match[1]!),
      );
      expect([...imported].filter((name) => !declared.has(name))).toEqual([]);
    },
  );
});
