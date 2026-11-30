/*
 * UI SDK's custom elements (`@ui-sdk/web`, "UI SDK as web components") bound
 * for Effect UI views with `Html.customElement`: a tag, the JavaScript
 * properties a view writes, and the events it hears. A view calls a binding
 * with its `h`, as it calls `h.div`: `UiSwitch(h).prop("checked", on)`.
 *
 * This file registers nothing: importing a binding must stay safe where there is
 * no DOM (scene tests). `sdk-register.ts`, which `main.ts` imports, defines the
 * elements, and the page has one copy of them, so an extension's views use the
 * same ones (see `scripts/shared-modules.ts`).
 *
 * Every change event has the same `detail`: `value` (the requested value),
 * `reason`, `source` and the DOM `event`. Only `value` is declared; the rest is
 * for a handler that needs it through `.on(name, ...)` with its own Schema.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";

const Value = <S extends Schema.Top>(value: S) => Schema.Struct({ value });
const NoDetail = Schema.Struct({});

/** A part with nothing to declare: attributes, children and native events. */
const part = <const Tag extends string>(tag: Tag) =>
  Html.customElement({ tag });

const Text = Schema.NullOr(Schema.String);
const Texts = Schema.Array(Schema.String);

/** Items given as data: a string is its own value and label. */
export const ListItem = Schema.Union([
  Schema.String,
  Schema.Struct({
    value: Schema.String,
    label: Schema.optionalKey(Schema.String),
    disabled: Schema.optionalKey(Schema.Boolean),
  }),
]);

// Button ---------------------------------------------------------------------
export const UiButton = Html.customElement({
  tag: "ui-button",
  properties: { disabled: Schema.Boolean },
  events: { action: NoDetail },
});

// Fields ---------------------------------------------------------------------
export const UiInput = Html.customElement({
  tag: "ui-input",
  events: { valuechange: Value(Schema.String) },
});
export const UiInputGroup = part("ui-input-group");
export const UiInputClear = part("ui-input-clear");
export const UiTextarea = Html.customElement({
  tag: "ui-textarea",
  events: { valuechange: Value(Schema.String) },
});
export const UiLabel = part("ui-label");
export const UiSeparator = part("ui-separator");

// Switch, checkbox, toggles ------------------------------------------------------
export const UiSwitch = Html.customElement({
  tag: "ui-switch",
  properties: { checked: Schema.Boolean, disabled: Schema.Boolean },
  events: { checkedchange: Value(Schema.Boolean) },
});
export const UiSwitchThumb = part("ui-switch-thumb");

export const UiCheckbox = Html.customElement({
  tag: "ui-checkbox",
  properties: { checked: Schema.Boolean, disabled: Schema.Boolean },
  events: { checkedchange: Value(Schema.Boolean) },
});
export const UiCheckboxIndicator = part("ui-checkbox-indicator");

export const UiToggle = Html.customElement({
  tag: "ui-toggle",
  properties: { pressed: Schema.Boolean, disabled: Schema.Boolean },
  events: { pressedchange: Value(Schema.Boolean) },
});
export const UiToggleGroup = Html.customElement({
  tag: "ui-toggle-group",
  properties: { value: Texts },
  events: { valuechange: Value(Texts) },
});

export const UiSegmentedControl = Html.customElement({
  tag: "ui-segmented-control",
  properties: { value: Text },
  events: { valuechange: Value(Text) },
});
export const UiSegmentedControlItem = part("ui-segmented-control-item");
export const UiSegmentedControlIndicator = part(
  "ui-segmented-control-indicator",
);

// Select ---------------------------------------------------------------------
export const UiSelect = Html.customElement({
  tag: "ui-select",
  properties: { value: Text, items: Schema.Array(ListItem) },
  events: {
    valuechange: Value(Text),
    openchange: Value(Schema.Boolean),
  },
});
export const UiSelectTrigger = part("ui-select-trigger");
export const UiSelectValue = part("ui-select-value");
export const UiSelectContent = part("ui-select-content");
export const UiSelectItem = part("ui-select-item");
export const UiSelectItemText = part("ui-select-item-text");
export const UiSelectItemIndicator = part("ui-select-item-indicator");

// Tabs -----------------------------------------------------------------------
export const UiTabs = Html.customElement({
  tag: "ui-tabs",
  properties: { value: Text },
  events: { valuechange: Value(Text) },
});
export const UiTabsList = part("ui-tabs-list");
export const UiTabsTab = part("ui-tabs-tab");
export const UiTabsPanel = part("ui-tabs-panel");
export const UiTabsIndicator = part("ui-tabs-indicator");

// Overlays -------------------------------------------------------------------
const open = {
  properties: { open: Schema.Boolean },
  events: { openchange: Value(Schema.Boolean) },
};

export const UiDialog = Html.customElement({ tag: "ui-dialog", ...open });
export const UiDialogTrigger = part("ui-dialog-trigger");
export const UiDialogClose = part("ui-dialog-close");
export const UiDialogBackdrop = part("ui-dialog-backdrop");
export const UiDialogContent = part("ui-dialog-content");
export const UiDialogTitle = part("ui-dialog-title");
export const UiDialogDescription = part("ui-dialog-description");

export const UiDrawer = Html.customElement({ tag: "ui-drawer", ...open });
export const UiDrawerTrigger = part("ui-drawer-trigger");
export const UiDrawerClose = part("ui-drawer-close");
export const UiDrawerBackdrop = part("ui-drawer-backdrop");
export const UiDrawerViewport = part("ui-drawer-viewport");
export const UiDrawerContent = part("ui-drawer-content");
export const UiDrawerTitle = part("ui-drawer-title");
export const UiDrawerDescription = part("ui-drawer-description");

export const UiPopover = Html.customElement({ tag: "ui-popover", ...open });
export const UiPopoverTrigger = part("ui-popover-trigger");
export const UiPopoverClose = part("ui-popover-close");
export const UiPopoverContent = part("ui-popover-content");
export const UiPopoverTitle = part("ui-popover-title");
export const UiPopoverDescription = part("ui-popover-description");

export const UiTooltip = Html.customElement({ tag: "ui-tooltip" });
export const UiTooltipTrigger = part("ui-tooltip-trigger");
export const UiTooltipContent = part("ui-tooltip-content");

export const UiMenu = Html.customElement({
  tag: "ui-menu",
  properties: { open: Schema.Boolean },
  events: {
    openchange: Value(Schema.Boolean),
    action: Value(Schema.NullOr(Schema.String)),
  },
});
export const UiMenuTrigger = part("ui-menu-trigger");
export const UiMenuContent = part("ui-menu-content");
export const UiMenuItem = Html.customElement({
  tag: "ui-menu-item",
  events: { select: NoDetail },
});
export const UiMenuCheckboxItem = part("ui-menu-checkbox-item");
export const UiMenuGroup = part("ui-menu-group");
export const UiMenuGroupLabel = part("ui-menu-group-label");
export const UiMenuSeparator = part("ui-menu-separator");
export const UiMenuShortcut = part("ui-menu-shortcut");

// Scrolling and toasts ---------------------------------------------------------
export const UiScrollArea = part("ui-scroll-area");
export const UiScrollAreaViewport = part("ui-scroll-area-viewport");
export const UiScrollAreaContent = part("ui-scroll-area-content");
export const UiScrollAreaScrollbar = part("ui-scroll-area-scrollbar");
export const UiScrollAreaThumb = part("ui-scroll-area-thumb");
export const UiToastRegion = part("ui-toast-region");

// Waterfall --------------------------------------------------------------------
/** A span: `value`, `label`, `start` and `duration` in ms, and the spans it started. */
export interface WaterfallItem {
  readonly value: string;
  readonly label: string;
  readonly start: number;
  readonly duration: number;
  readonly children?: ReadonlyArray<WaterfallItem>;
}

export const UiWaterfall = Html.customElement({
  tag: "ui-waterfall",
  properties: {
    items: Schema.Array(Schema.Unknown),
    range: Schema.Tuple([Schema.Number, Schema.Number]),
    value: Text,
    expanded: Texts,
  },
  events: {
    valuechange: Value(Text),
    expandedchange: Value(Texts),
  },
});
export const UiWaterfallHeaderRow = part("ui-waterfall-header-row");
export const UiWaterfallColumnHeader = part("ui-waterfall-column-header");
export const UiWaterfallAxis = part("ui-waterfall-axis");
export const UiWaterfallRow = part("ui-waterfall-row");
export const UiWaterfallRowHeader = part("ui-waterfall-row-header");
export const UiWaterfallCell = part("ui-waterfall-cell");
export const UiWaterfallBar = part("ui-waterfall-bar");
