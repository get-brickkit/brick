import type { Html } from "@effect/ui/html";

/**
 * An icon: the data `lucide` exports (`import { Activity } from "lucide"`), a
 * list of `[tag, attributes]` pairs. Extensions bring their own, as data.
 */
export type IconNode = ReadonlyArray<
  readonly [string, Readonly<Record<string, string | number | undefined>>]
>;

/** An icon as an inline SVG, sized by its class (`size-4` unless the class says otherwise). */
export const icon = <M>(h: Html.H<M>, node: IconNode, className = "") =>
  h.svg
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    } as never)
    .class(className.includes("size-") ? "" : "size-4", className)
    .children(
      node.map(([tag, attributes], index) =>
        // The tag and attribute names come from icon data, which the types cannot know.
        (h as unknown as Record<string, Html.H<M>["path"]>)[tag]!
          .key(String(index))
          .attrs(
            Object.fromEntries(
              Object.entries(attributes)
                .filter(([, value]) => value !== undefined)
                .map(([name, value]) => [name, String(value)]),
            ) as never,
          ),
      ),
    );
