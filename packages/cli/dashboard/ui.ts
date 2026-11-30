/*
 * The dashboard's stateless view helpers: the design system's buttons, badges,
 * panels, tables and the rest, as functions of `h`. They return the root's
 * builder, so a caller chains `.on(...)`, `.class(...)` and `.children(...)`
 * after them (`Button(h, { variant: "outline" }).on("click", msg).children("Go")`).
 *
 * The class strings are the shadcn components' the dashboard has always used,
 * so the look is the same. `@brickkit/cli/dashboard` re-exports this file.
 */
import type { Html } from "@effect/ui/html";
import type { View } from "@effect/ui";
import { icon, type IconNode } from "./icons";

export { icon, type IconNode } from "./icons";

const BUTTON_BASE =
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

const BUTTON_VARIANTS = {
  default: "bg-primary text-primary-foreground hover:bg-primary/80",
  outline:
    "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  secondary:
    "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
  ghost:
    "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
  destructive:
    "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
  link: "text-primary underline-offset-4 hover:underline",
} as const;

const BUTTON_SIZES = {
  default: "h-8 gap-1.5 px-2.5",
  xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
  sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] [&_svg:not([class*='size-'])]:size-3.5",
  lg: "h-9 gap-1.5 px-2.5",
  icon: "size-8",
  "icon-xs":
    "size-6 rounded-[min(var(--radius-md),10px)] [&_svg:not([class*='size-'])]:size-3",
  "icon-sm": "size-7 rounded-[min(var(--radius-md),12px)]",
  "icon-lg": "size-9",
} as const;

export type ButtonVariant = keyof typeof BUTTON_VARIANTS;
export type ButtonSize = keyof typeof BUTTON_SIZES;

/** The class names of a button, for an `a` or any element that should look like one. */
export const buttonClass = (
  variant: ButtonVariant = "default",
  size: ButtonSize = "default",
): string => `${BUTTON_BASE} ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]}`;

/** A `<button type="button">` in the design system. */
export const Button = <M>(
  h: Html.H<M>,
  options: { variant?: ButtonVariant; size?: ButtonSize } = {},
) =>
  h.button
    .attr("type", "button")
    .class(buttonClass(options.variant, options.size));

const BADGE_BASE =
  "inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-4xl border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3!";

const BADGE_VARIANTS = {
  default: "bg-primary text-primary-foreground",
  secondary: "bg-secondary text-secondary-foreground",
  destructive: "bg-destructive/10 text-destructive dark:bg-destructive/20",
  outline: "border-border text-foreground",
  ghost: "",
  link: "text-primary underline-offset-4 hover:underline",
} as const;

export type BadgeVariant = keyof typeof BADGE_VARIANTS;

export const badgeClass = (variant: BadgeVariant = "default"): string =>
  `${BADGE_BASE} ${BADGE_VARIANTS[variant]}`;

export const Badge = <M>(h: Html.H<M>, variant: BadgeVariant = "default") =>
  h.span.class(badgeClass(variant));

/** The landing page's card: a square, 1px-bordered surface. A `title` is a heading row. */
export const Panel = <M>(h: Html.H<M>) =>
  h.div.class(
    "relative flex min-w-0 flex-col overflow-hidden border bg-card text-sm text-card-foreground",
  );

/** A panel's heading row: place it first among a panel's children. */
export const PanelTitle = <M>(h: Html.H<M>, title: View.Input<M, unknown>) =>
  h.div.class("border-b px-4 py-3 text-sm font-medium").children(title);

export const Card = <M>(h: Html.H<M>) =>
  h.div.class(
    "flex flex-col gap-4 overflow-hidden rounded-xl bg-card py-4 text-sm text-card-foreground ring-1 ring-foreground/10",
  );
export const CardHeader = <M>(h: Html.H<M>) =>
  h.div.class("grid auto-rows-min items-start gap-1 px-4");
export const CardTitle = <M>(h: Html.H<M>) =>
  h.div.class("text-base leading-snug font-medium");
export const CardDescription = <M>(h: Html.H<M>) =>
  h.div.class("text-sm text-muted-foreground");
export const CardContent = <M>(h: Html.H<M>) => h.div.class("px-4");

export const Kbd = <M>(h: Html.H<M>) =>
  h.kbd.class(
    "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none",
  );

export const Separator = <M>(
  h: Html.H<M>,
  orientation: "horizontal" | "vertical" = "horizontal",
) =>
  h.div
    .attr("role", "separator")
    .class(
      "shrink-0 bg-border",
      orientation === "horizontal" ? "h-px w-full" : "w-px self-stretch",
    );

export const Input = <M>(h: Html.H<M>) =>
  h.input.class(
    "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30",
  );

// Tables
export const Table = <M>(h: Html.H<M>) =>
  h.div
    .class("relative w-full overflow-x-auto")
    .forward((root) =>
      h.table.class("w-full caption-bottom text-sm").children(root),
    );
export const TableHeader = <M>(h: Html.H<M>) =>
  h.thead.class("[&_tr]:border-b");
export const TableBody = <M>(h: Html.H<M>) =>
  h.tbody.class("[&_tr:last-child]:border-0");
export const TableRow = <M>(h: Html.H<M>) =>
  h.tr.class("border-b transition-colors hover:bg-muted/50");
export const TableHead = <M>(h: Html.H<M>) =>
  h.th.class(
    "h-10 px-2 text-left align-middle font-medium whitespace-nowrap text-foreground",
  );
export const TableCell = <M>(h: Html.H<M>) =>
  h.td.class("p-2 align-middle whitespace-nowrap");

// Page furniture
export const PageHeader = <M, A extends View.Input<M, unknown> = never>(
  h: Html.H<M>,
  options: { title: string; description?: string; actions?: A },
) =>
  h.div
    .class("flex min-h-8 items-center justify-between gap-4")
    .children(
      h.div(
        h.h1.class("text-2xl leading-8 font-semibold").children(options.title),
        options.description === undefined
          ? null
          : h.p
              .class("text-xs text-muted-foreground")
              .children(options.description),
      ),
      options.actions ?? null,
    );

export const Empty = <M>(h: Html.H<M>, title: string, hint?: string) =>
  h.div
    .class(
      "grid place-items-center gap-1 px-4 py-12 text-center text-sm text-muted-foreground",
    )
    .children(
      h.div(title),
      hint === undefined ? null : h.div.class("text-xs").children(hint),
    );

/** Miniature stacked-block bar chart, with the newest column emphasized. */
export const SparkBars = <M>(h: Html.H<M>, values: ReadonlyArray<number>) => {
  const max = Math.max(...values, 0);
  return h.div
    .attr("aria-hidden", "true")
    .class("flex h-18 shrink-0 items-end gap-1")
    .children(
      values.map((value, index) => {
        const blocks =
          max === 0 ? 1 : Math.max(1, Math.round((value / max) * 9));
        const last = index === values.length - 1;
        return h.span
          .key(String(index))
          .class("flex flex-col-reverse gap-px")
          .children(
            Array.from({ length: blocks }, (_, block) =>
              h.span
                .key(String(block))
                .class(
                  "h-1.5 w-1.25",
                  last ? "bg-foreground" : "bg-foreground/22",
                ),
            ),
          );
      }),
    );
};

/** A card with a small icon and label, a large value, a note and an optional sparkline. */
export const Metric = <M>(
  h: Html.H<M>,
  options: {
    icon?: IconNode;
    label: string;
    value: string | number | undefined;
    note?: string;
    spark?: ReadonlyArray<number>;
  },
) =>
  Panel(h).children(
    h.div
      .class("flex justify-between gap-2 p-4")
      .children(
        h.div
          .class("min-w-0")
          .children(
            h.div
              .class(
                "flex items-center gap-1.5 text-xs tracking-wide text-muted-foreground",
              )
              .children(
                options.icon === undefined
                  ? null
                  : icon(h, options.icon, "size-3"),
                options.label,
              ),
            h.div
              .class("mt-1 text-2xl font-medium tracking-tight tabular-nums")
              .children(
                options.value === undefined ? "—" : String(options.value),
              ),
            h.div
              .class(
                "mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground",
              )
              .children(options.note ?? ""),
          ),
        options.spark === undefined ? null : SparkBars(h, options.spark),
      ),
  );
