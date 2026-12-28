import { useTheme } from "fumadocs-ui/provider/base";
import * as React from "react";

import { MonitorIcon, MoonIcon, SunIcon } from "@/components/icons";
import { buttonVariants } from "@/components/ui/button";

const themes = [
  { value: "light", label: "Light", Icon: SunIcon },
  { value: "dark", label: "Dark", Icon: MoonIcon },
  { value: "system", label: "System", Icon: MonitorIcon },
];

/** The browser's own popover and radio buttons. A menu library would be in the first download of every page. */
export function ThemeToggle() {
  const id = React.useId();
  const { theme, setTheme } = useTheme();
  // Only the browser knows the theme, so the choices are drawn when it opens.
  const [open, setOpen] = React.useState(false);
  const popover = React.useRef<HTMLDivElement>(null);

  // The button works before React does, so the popover can be open by now.
  React.useEffect(() => {
    // An old browser has no popover, and throws on the selector.
    if (!("popover" in HTMLElement.prototype)) return;
    if (popover.current?.matches(":popover-open")) setOpen(true);
  }, []);

  React.useEffect(() => {
    if (open) popover.current?.querySelector<HTMLElement>(":checked")?.focus();
  }, [open]);

  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-label="Theme"
        className={buttonVariants({ variant: "ghost", size: "icon" })}
      >
        {/* Chosen by CSS, which knows the theme before React does. */}
        <SunIcon className="dark:hidden" />
        <MoonIcon className="hidden dark:block" />
      </button>
      <div
        ref={popover}
        id={id}
        popover="auto"
        className="theme-menu"
        role="radiogroup"
        aria-label="Theme"
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        {open &&
          themes.map(({ value, label, Icon }) => (
            <label
              key={value}
              // A press chooses and closes. The arrow keys also click the radio
              // button, but not its label, so they only choose.
              onClick={(event) => {
                if (event.target instanceof HTMLInputElement) return;
                setTimeout(() => popover.current?.hidePopover());
              }}
            >
              <input
                type="radio"
                name={id}
                className="sr-only"
                checked={(theme ?? "system") === value}
                onChange={() => setTheme(value)}
              />
              <Icon className="size-4" />
              {label}
            </label>
          ))}
      </div>
    </>
  );
}
