/*
 * The extension at run time: loading the module the page was served with, and
 * rendering what it supplies (slots, pages, the root) where the dashboard puts
 * it. Every piece sits behind its own failure fallback, so one that throws shows
 * its error where it would have been and the rest of the dashboard keeps working.
 */
import type { Html } from "@effect/ui/html";
import { SHELL, type ExtensionPart } from "../src/dashboard-protocol";
import {
  mergeExtensions,
  type DashboardExtension,
  type DashboardSlots,
  type SidebarSlotContext,
  type SlotContext,
} from "./extension-registry";

export interface LoadedExtension {
  extension?: DashboardExtension;
  /** The roots of the app's extension and its plugins', outermost first. */
  roots?: NonNullable<DashboardExtension["root"]>[];
  /** Why it could not be loaded or registered. */
  error?: string;
}

/** What the page loaded, set once before the app mounts (`main.ts`). */
let loaded: LoadedExtension = {};
export const setLoadedExtension = (value: LoadedExtension): void => {
  loaded = value;
};
export const loadedExtension = (): LoadedExtension => loaded;

/**
 * Import the module the page names (see the shell's `brick-extension` meta).
 * Effect, Effect UI and the UI kit it imports are the dashboard's own, by the
 * import map. With plugins it lists several parts instead, which are loaded
 * and merged.
 */
export async function loadExtension(): Promise<LoadedExtension> {
  const src = document
    .querySelector(SHELL.extensionMeta)
    ?.getAttribute("data-src");
  if (!src) return {};
  try {
    const url = new URL(src, location.href).href;
    const module = (await import(/* @vite-ignore */ url)) as {
      default?: unknown;
      parts?: ExtensionPart[];
    };
    if (Array.isArray(module.parts)) return await loadParts(module.parts, url);
    if (!module.default || typeof module.default !== "object")
      throw new Error(
        "The module must default-export defineDashboard({ ... }).",
      );
    const extension = module.default as DashboardExtension;
    return { extension, roots: extension.root ? [extension.root] : [] };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Import each part apart, so one that throws leaves the others, and merge
 * them; their roots nest in order.
 */
export async function loadParts(
  parts: readonly ExtensionPart[],
  base: string,
): Promise<LoadedExtension> {
  const results = await Promise.allSettled(
    parts.map(
      (part) =>
        import(/* @vite-ignore */ new URL(part.src, base).href) as Promise<{
          default?: unknown;
        }>,
    ),
  );
  const extensions = parts.flatMap((part, index) => {
    const result = results[index]!;
    const extension =
      result.status === "fulfilled" ? result.value.default : undefined;
    if (extension && typeof extension === "object")
      return [{ ...part, extension: extension as DashboardExtension }];
    console.error(
      `[Brick dashboard] Extension ${part.name} failed to load:`,
      result.status === "rejected"
        ? result.reason
        : "it must default-export defineDashboard({ ... })",
    );
    return [];
  });
  return {
    extension: mergeExtensions(extensions),
    roots: extensions.flatMap(({ extension }) =>
      extension.root ? [extension.root] : [],
    ),
  };
}

/** An extension's failure, shown where the failing piece would be. */
export const ExtensionError = <M>(
  h: Html.H<M>,
  name: string,
  message: string,
) =>
  h.div
    .attr("role", "alert")
    .class("border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs")
    .children(
      h.div
        .class("font-medium text-destructive")
        .children(`Dashboard extension: ${name} failed`),
      h.pre
        .class(
          "mt-1 font-mono [overflow-wrap:anywhere] whitespace-pre-wrap text-muted-foreground",
        )
        .children(message),
    );

/** A loosely typed call of an extension's component: its own types are the author's. */
type Call = (
  h: unknown,
  options: {
    key: string;
    props: object;
    slots?: Record<string, unknown>;
    fallback: (result: unknown) => unknown;
  },
) => never;

export const failureMessage = (result: unknown): string => {
  const cause = (result as { cause?: unknown } | null)?.cause;
  return cause instanceof Error
    ? cause.message
    : typeof cause === "string"
      ? cause
      : "The component failed.";
};

/**
 * Call an extension's component, behind a fallback that shows its failure.
 * `props` are what the component's props Schema describes.
 */
export const mountExtension = <M>(
  h: Html.H<M>,
  name: string,
  component: unknown,
  key: string,
  props: object,
  slots?: Record<string, unknown>,
) =>
  (component as Call)(h, {
    key,
    props,
    ...(slots ? { slots } : {}),
    // A failed wrapper (a root) still gives what it wraps, below the error.
    fallback: (result) => {
      const error = ExtensionError(h, name, failureMessage(result));
      return slots?.children === undefined
        ? error
        : h.div.children(error, slots.children as never);
    },
  });

type ComponentSlot = Exclude<keyof DashboardSlots, "request.drawer.tabs">;

/**
 * Whatever the extension put in `name`, with the context the slot gives (the
 * sidebar's slots also get `expanded`).
 */
export const Slot = <M>(
  h: Html.H<M>,
  name: ComponentSlot,
  context: SlotContext | SidebarSlotContext,
) => {
  const filled = loaded.extension?.slots?.[name];
  return filled
    ? mountExtension(h, `slot ${name}`, filled, `slot-${name}`, context)
    : null;
};
