/*
 * The dashboard's base components, built on UI SDK's web components
 * (`@ui-sdk/web`, bound in `sdk-elements.ts`) and styled with the dashboard's
 * own tokens and the shadcn (`base-nova`) class strings it has always used, so
 * the look is unchanged. UI SDK supplies the behavior: focus, keyboard, ARIA,
 * the top layer, positioning, pending states.
 *
 * Each helper is a function of the view's `h` that returns the part's builder,
 * so a caller chains `.class(...)`, `.on(...)` and `.children(...)` after it,
 * and composes parts as UI SDK's docs do (`https://ui-sdk.dev`):
 *
 *     Popover(h).prop("open", open).on("openchange", ({ value }) => ...).children(
 *       PopoverTrigger(h).children(Button(h, { variant: "outline" }).children("Open")),
 *       PopoverContent(h).children("..."),
 *     )
 *
 * `@brickkit/cli/dashboard` re-exports this file for a project's dashboard
 * extension. The elements themselves are defined by the page (`sdk-register.ts`).
 */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import {
  UiButton,
  UiCheckbox,
  UiCheckboxIndicator,
  UiDialog,
  UiDialogBackdrop,
  UiDialogClose,
  UiDialogContent,
  UiDialogDescription,
  UiDialogTitle,
  UiDialogTrigger,
  UiDrawer,
  UiDrawerBackdrop,
  UiDrawerClose,
  UiDrawerContent,
  UiDrawerDescription,
  UiDrawerTitle,
  UiDrawerTrigger,
  UiDrawerViewport,
  UiInput,
  UiMenu,
  UiMenuContent,
  UiMenuGroup,
  UiMenuGroupLabel,
  UiMenuItem,
  UiMenuSeparator,
  UiMenuShortcut,
  UiMenuTrigger,
  UiPopover,
  UiPopoverClose,
  UiPopoverContent,
  UiPopoverDescription,
  UiPopoverTitle,
  UiPopoverTrigger,
  UiScrollArea,
  UiScrollAreaContent,
  UiScrollAreaScrollbar,
  UiScrollAreaThumb,
  UiScrollAreaViewport,
  UiSegmentedControl,
  UiSegmentedControlItem,
  UiSelect,
  UiSelectContent,
  UiSelectItem,
  UiSelectItemText,
  UiSelectTrigger,
  UiSelectValue,
  UiSwitch,
  UiSwitchThumb,
  UiTabs,
  UiTabsList,
  UiTabsPanel,
  UiTabsTab,
  UiTextarea,
  UiToggle,
  UiToggleGroup,
  UiToastRegion,
  UiTooltip,
  UiTooltipContent,
  UiTooltipTrigger,
} from "./sdk-elements";

export { toast } from "@ui-sdk/web/toast";
export * from "./sdk-elements";

// ---------------------------------------------------------------------------
// Button

const BUTTON_BASE =
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-[pending]:pointer-events-none data-[pending]:opacity-70 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

const BUTTON_VARIANTS = {
  default:
    "border-transparent bg-primary text-primary-foreground hover:bg-primary/80",
  outline:
    "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  secondary:
    "border-transparent bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
  ghost:
    "border-transparent hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
  destructive:
    "border-transparent bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
  link: "border-transparent text-primary underline-offset-4 hover:underline",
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

/**
 * A `<ui-button><button type="button">` in the design system. What the caller
 * chains (`.on("click", ...)`, `.disabled(...)`, `.children(...)`) lands on the
 * native button inside, as UI SDK's Button expects.
 */
export const Button = <M>(
  h: Html.H<M>,
  options: { variant?: ButtonVariant; size?: ButtonSize } = {},
) =>
  h.button
    .attr("type", "button")
    .class(buttonClass(options.variant, options.size))
    .forward((button) => UiButton(h).children(button));

// ---------------------------------------------------------------------------
// Fields

const FIELD_BASE =
  "w-full min-w-0 rounded-lg border border-input bg-transparent text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive dark:bg-input/30";

/** A `<ui-input><input>`; the caller chains `.value(...)`, `.on("input", ...)`, attributes. */
export const Input = <M>(h: Html.H<M>) =>
  h.input
    .class(FIELD_BASE, "h-8 px-2.5 py-1")
    .forward((input) => UiInput(h).children(input));

/** A `<ui-textarea><textarea>`. */
export const Textarea = <M>(h: Html.H<M>) =>
  h.textarea
    .class(FIELD_BASE, "min-h-16 px-2.5 py-1.5")
    .forward((textarea) => UiTextarea(h).children(textarea));

// ---------------------------------------------------------------------------
// Popups: shared surface and motion

const SURFACE =
  "z-50 rounded-lg border bg-popover text-popover-foreground shadow-md outline-none";
const MOTION =
  "origin-(--transform-origin) transition-[opacity,scale] duration-150 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 motion-reduce:transition-none";

// Popover --------------------------------------------------------------------
/** `open` and `openchange` control it; without them it opens from its trigger. */
export const Popover = <M>(h: Html.H<M>) => UiPopover(h);
/** The element that opens the popover. Give it the button or link to click. */
export const PopoverTrigger = <M>(h: Html.H<M>) => UiPopoverTrigger(h);
/** A control inside the popover that closes it. */
export const PopoverClose = <M>(h: Html.H<M>) => UiPopoverClose(h);
/** The popover's heading, which also names it for assistive technology. */
export const PopoverTitle = <M>(h: Html.H<M>) =>
  UiPopoverTitle(h).class("text-sm font-medium");
/** Muted text under the title that says what the popover is for. */
export const PopoverDescription = <M>(h: Html.H<M>) =>
  UiPopoverDescription(h).class("text-xs text-muted-foreground");
/** The popover's panel, placed 6px from its trigger. */
export const PopoverContent = <M>(h: Html.H<M>) =>
  UiPopoverContent(h)
    .attr("side-offset", "6")
    .class(SURFACE, MOTION, "w-80 p-3 text-sm");

// Tooltip --------------------------------------------------------------------
/** The tooltip's bubble. `Tooltip` builds it; use it directly only when you compose the tooltip parts yourself. */
export const TooltipContent = <M>(h: Html.H<M>) =>
  UiTooltipContent(h).class(
    "z-50 w-fit rounded-md bg-foreground px-2 py-1 text-xs text-background",
    MOTION,
  );

/**
 * A tooltip on any button or link: `Tooltip(h, "Copy", Button(h).children(...))`.
 * UI SDK names a button that has no name of its own from it, and describes one
 * that has. Keep it plain text: a tooltip cannot be focused.
 */
export const Tooltip = <M>(
  h: Html.H<M>,
  label: string,
  trigger: View.Input<M, never>,
  options: { side?: "top" | "right" | "bottom" | "left" } = {},
) =>
  UiTooltip(h).children(
    UiTooltipTrigger(h).children(trigger),
    TooltipContent(h).attr("side", options.side).children(label),
  );

// Dialog ---------------------------------------------------------------------
/** A modal dialog. Compose it from `DialogTrigger`, `DialogBackdrop` and `DialogContent`. */
export const Dialog = <M>(h: Html.H<M>) => UiDialog(h);
/** The element that opens the dialog. */
export const DialogTrigger = <M>(h: Html.H<M>) => UiDialogTrigger(h);
export const DialogClose = UiDialogClose;
/** The dimmed layer behind an open dialog. */
export const DialogBackdrop = <M>(h: Html.H<M>) =>
  UiDialogBackdrop(h).class(
    "fixed inset-0 z-50 bg-black/40 transition-opacity duration-150 data-starting-style:opacity-0 data-ending-style:opacity-0",
  );
/** The dialog's centered panel. Put a `DialogTitle`, a `DialogDescription` and your controls inside it. */
export const DialogContent = <M>(h: Html.H<M>) =>
  UiDialogContent(h).class(
    SURFACE,
    "fixed top-1/2 left-1/2 flex w-[min(calc(100vw-2rem),32rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl p-4 text-sm shadow-lg transition-[opacity,scale] duration-150 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0",
  );
/** The dialog's heading, which also names it for assistive technology. */
export const DialogTitle = <M>(h: Html.H<M>) =>
  UiDialogTitle(h).class("text-base font-medium");
/** Muted text under the title that says what the dialog asks. */
export const DialogDescription = <M>(h: Html.H<M>) =>
  UiDialogDescription(h).class("text-sm text-muted-foreground");

// Drawer ---------------------------------------------------------------------
/** A sheet that slides in from the edge of the screen. Compose it from `DrawerTrigger`, `DrawerBackdrop`, `DrawerViewport` and `DrawerContent`. */
export const Drawer = <M>(h: Html.H<M>) => UiDrawer(h);
/** The element that opens the drawer. */
export const DrawerTrigger = <M>(h: Html.H<M>) => UiDrawerTrigger(h);
export const DrawerClose = UiDrawerClose;
/** The dimmed, blurred layer behind an open drawer. */
export const DrawerBackdrop = <M>(h: Html.H<M>) =>
  UiDrawerBackdrop(h).class("fixed inset-0 bg-background/60 backdrop-blur-sm");
/** The layer that positions the drawer; `DrawerContent` goes inside it. */
export const DrawerViewport = <M>(h: Html.H<M>) => UiDrawerViewport(h);
/** The sheet itself: the drawer places and moves it, this gives it a size and a surface. */
export const DrawerContent = <M>(h: Html.H<M>) =>
  UiDrawerContent(h).class(
    "flex h-full max-w-full flex-col border-r bg-card text-card-foreground outline-none data-[side=end]:border-r-0 data-[side=end]:border-l",
  );
/** The drawer's heading, which also names it for assistive technology. */
export const DrawerTitle = <M>(h: Html.H<M>) =>
  UiDrawerTitle(h).class("text-base font-medium");
/** Muted text under the title that says what the drawer holds. */
export const DrawerDescription = <M>(h: Html.H<M>) =>
  UiDrawerDescription(h).class("text-sm text-muted-foreground");

// Menu -----------------------------------------------------------------------
/** `action` carries the chosen item's `value`. */
export const Menu = <M>(h: Html.H<M>) => UiMenu(h);
/** The button that opens the menu. */
export const MenuTrigger = <M>(h: Html.H<M>) => UiMenuTrigger(h);
/** The menu's list of items, shown while the menu is open. */
export const MenuContent = <M>(h: Html.H<M>) =>
  UiMenuContent(h).class(
    SURFACE,
    MOTION,
    "min-w-40 border bg-popover p-1 text-sm",
  );
/** One choice in the menu. Its `value` is what the menu's `action` event carries. */
export const MenuItem = <M>(h: Html.H<M>) =>
  UiMenuItem(h).class(
    "relative flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-muted data-highlighted:text-foreground data-[destructive]:text-destructive [&_svg]:size-4 [&_svg]:shrink-0",
  );
/** Groups related items under one `MenuGroupLabel`. */
export const MenuGroup = <M>(h: Html.H<M>) => UiMenuGroup(h);
/** The heading of a `MenuGroup`. */
export const MenuGroupLabel = <M>(h: Html.H<M>) =>
  UiMenuGroupLabel(h).class("px-2 py-1.5 text-xs text-muted-foreground");
/** A thin line between groups of items. */
export const MenuSeparator = <M>(h: Html.H<M>) =>
  UiMenuSeparator(h).class("-mx-1 my-1 block h-px bg-border");
/** Right-aligned hint text on an item, such as a key combination. */
export const MenuShortcut = <M>(h: Html.H<M>) =>
  UiMenuShortcut(h).class("ml-auto text-xs text-muted-foreground");

// ---------------------------------------------------------------------------
// Select

const SELECT_TRIGGER =
  "flex min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-2.5 text-sm whitespace-nowrap outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive data-[placeholder]:text-muted-foreground dark:bg-input/30 dark:hover:bg-input/50";

/** The list of options a `Select` opens. `Select` builds it; use it directly only when you compose `UiSelect` yourself. */
export const SelectContent = <M>(h: Html.H<M>) =>
  UiSelectContent(h).class(
    SURFACE,
    MOTION,
    "max-h-(--available-height) min-w-(--anchor-width) overflow-y-auto p-1 text-sm",
  );
/** One option in a `Select`, with its `value` and `label` as attributes. */
export const SelectItem = <M>(h: Html.H<M>) =>
  UiSelectItem(h).class(
    "relative flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-muted data-highlighted:text-foreground data-selected:font-medium",
  );

/**
 * A select over `items`: `Select(h, { label, value, items, onChange })`. `value` is
 * the chosen item's value, or `null` for none (the placeholder shows). A
 * caller that needs more (groups, search, icons) composes `UiSelect` and the
 * `ui-select-*` parts as UI SDK documents.
 */
export const Select = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string | null;
    readonly items: ReadonlyArray<{
      readonly value: string;
      readonly label: string;
      readonly disabled?: boolean;
    }>;
    readonly onChange: (value: string | null) => M | undefined;
    readonly placeholder?: string;
    readonly size?: "default" | "sm";
    readonly class?: string;
  },
) =>
  UiSelect(h)
    .prop("value", options.value)
    .attr("placeholder", options.placeholder)
    .class(options.class)
    .on("valuechange", ({ value }) => options.onChange(value))
    .children(
      UiSelectTrigger(h).children(
        h.button
          .attr("type", "button")
          .attr("aria-label", options.label)
          .class(
            SELECT_TRIGGER,
            options.size === "sm" ? "h-7 w-auto px-2 text-xs" : "h-8 w-full",
          )
          .children(
            UiSelectValue(h).class("min-w-0 flex-1 truncate text-left"),
            h.span.class("shrink-0 text-muted-foreground").children("▾"),
          ),
      ),
      SelectContent(h).children(
        options.items.map((item) =>
          SelectItem(h)
            .key(item.value)
            .attr("value", item.value)
            .attr("label", item.label)
            .attr("disabled", item.disabled ? "" : undefined)
            .children(UiSelectItemText(h).children(item.label)),
        ),
      ),
    );

// ---------------------------------------------------------------------------
// Tabs

/** A set of tabs. Compose it from `TabsList`, `TabsTab` and `TabsPanel`. */
export const Tabs = <M>(h: Html.H<M>) => UiTabs(h);
/** The row that holds the tab buttons. */
export const TabsList = <M>(h: Html.H<M>) =>
  UiTabsList(h).class("flex gap-1 border-b px-2");
/** The wrapper of a tab's button: UI SDK puts the role and the state (`aria-selected`, `data-selected`) on the button inside, which is what `TABS_TAB_BUTTON` styles. */
export const TabsTab = <M>(h: Html.H<M>) => UiTabsTab(h);
export const TABS_TAB_BUTTON =
  "-mb-px border-b-2 border-transparent px-2 py-2 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground aria-selected:border-foreground aria-selected:text-foreground";
/** The content shown while its tab is selected. */
export const TabsPanel = <M>(h: Html.H<M>) => UiTabsPanel(h);

// ---------------------------------------------------------------------------
// Switch, checkbox, toggles

/** The control itself; wrap it and its text in a `label`. */
export const Switch = <M>(h: Html.H<M>) =>
  UiSwitch(h)
    .class(
      "group/switch inline-flex h-5 w-9 shrink-0 cursor-default items-center rounded-full border border-transparent bg-input p-0.5 outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:bg-primary data-disabled:pointer-events-none data-disabled:opacity-50",
    )
    .children(
      UiSwitchThumb(h).class(
        "block size-4 rounded-full bg-background shadow-sm transition-transform data-checked:translate-x-4 dark:data-checked:bg-primary-foreground",
      ),
    );

/** The control itself, with its check; wrap it and its text in a `label`. */
export const Checkbox = <M>(h: Html.H<M>, check: View.Input<M, never>) =>
  UiCheckbox(h)
    .class(
      "inline-flex size-4 shrink-0 cursor-default items-center justify-center rounded-[4px] border border-input bg-transparent outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-disabled:pointer-events-none data-disabled:opacity-50 data-indeterminate:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground dark:bg-input/30",
    )
    .children(
      UiCheckboxIndicator(h)
        .class("flex items-center justify-center text-current [&_svg]:size-3")
        .children(check),
    );

/** A row of `Toggle` buttons. Its `value` lists the pressed ones. */
export const ToggleGroup = <M>(h: Html.H<M>) => UiToggleGroup(h);
const TOGGLE =
  "group/toggle inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-input bg-transparent px-2.5 text-sm font-medium whitespace-nowrap transition-all outline-none hover:bg-muted hover:text-foreground focus:z-10 focus-visible:z-10 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-muted";
/** A `<ui-toggle value><button>`; in a `ToggleGroup` the group's value lists the pressed ones. */
export const Toggle = <M>(h: Html.H<M>, value?: string) =>
  h.button
    .attr("type", "button")
    .class(TOGGLE)
    .forward((button) => UiToggle(h).attr("value", value).children(button));

// Segmented control ----------------------------------------------------------
/** A row of outlined options of which one is checked, with an indicator that slides to it. */
export const SegmentedControl = <M>(h: Html.H<M>) =>
  UiSegmentedControl(h).class(
    "relative isolate inline-flex w-fit flex-row items-center gap-2 rounded-lg",
  );
/** One option of a `SegmentedControl`. The checked item gets the sliding indicator. */
export const SegmentedControlItem = <M>(h: Html.H<M>) =>
  UiSegmentedControlItem(h).class(
    "inline-flex h-8 min-w-8 shrink-0 cursor-default items-center justify-center gap-1 rounded-lg border border-input bg-transparent px-2.5 text-sm font-medium whitespace-nowrap transition-colors outline-none select-none hover:bg-muted hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 data-checked:bg-muted data-disabled:pointer-events-none data-disabled:opacity-50",
  );

// ---------------------------------------------------------------------------
// Scroll area

const SCROLLBAR =
  "flex touch-none p-px opacity-0 transition-opacity select-none data-[hovering]:opacity-100 data-[scrolling]:opacity-100 data-[orientation=vertical]:w-2 data-[orientation=vertical]:flex-col data-[orientation=horizontal]:h-2 data-[orientation=horizontal]:flex-row";

/**
 * Native scrolling with styled scrollbars. The root takes a size through
 * `options.class` (`h-full`, `max-h-96`); what the caller chains (`.children(...)`)
 * is the content, and it scrolls inside.
 */
export const ScrollArea = <M>(
  h: Html.H<M>,
  options: { readonly class?: string; readonly horizontal?: boolean } = {},
) =>
  UiScrollAreaContent(h)
    .class("min-w-0")
    .forward((content) =>
      UiScrollArea(h)
        .class("relative block min-h-0 min-w-0 overflow-hidden", options.class)
        .children(
          UiScrollAreaViewport(h)
            .class("size-full overscroll-contain outline-none")
            .children(content),
          UiScrollAreaScrollbar(h)
            .attr("orientation", "vertical")
            .class(SCROLLBAR, "absolute top-0 right-0 bottom-0")
            .children(
              UiScrollAreaThumb(h).class(
                "relative flex-1 rounded-full bg-border",
              ),
            ),
          options.horizontal
            ? UiScrollAreaScrollbar(h)
                .attr("orientation", "horizontal")
                .class(SCROLLBAR, "absolute right-0 bottom-0 left-0")
                .children(
                  UiScrollAreaThumb(h).class(
                    "relative flex-1 rounded-full bg-border",
                  ),
                )
            : null,
        ),
    );

// ---------------------------------------------------------------------------
// Toasts

/**
 * Where `toast("Saved")`, `toast.error(...)` and the rest appear: place one at
 * the app's root. The dashboard's shell has it, so an extension only calls
 * `toast`. Its look is `[data-slot="toast"]` in `styles.css`.
 */
export const ToastRegion = <M>(h: Html.H<M>) => UiToastRegion(h);
