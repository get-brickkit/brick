import { describe, expect, it } from "bun:test";
import { HtmlScene } from "@effect/ui/html/testing";
import { Story } from "@effect/ui/testing";
import { Effect } from "effect";
import { Shell, ShellMessage } from "../dashboard/app";
import { DashboardProvider } from "../dashboard/dashboard-provider";
import type { AppRoute } from "../dashboard/routes";
import { initialState } from "../dashboard/state";

const route = (_tag: string) => ({ _tag, params: {} }) as unknown as AppRoute;
const failure = { id: 3 } as never;

const scene = (start: string, test: (s: any) => void) =>
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        test(yield* HtmlScene.make(Shell, { route: route(start) } as never));
      }),
    ),
  );

/** The red dots that mark unread errors: on the bell, and on the collapsed sidebar's link. */
const dots = (node: any): number =>
  (typeof node?.attrs?.class === "string" &&
  node.attrs.class.includes("absolute top-1.5 right-1.5")
    ? 1
    : 0) +
  (node?.children ?? []).reduce((sum: number, c: any) => sum + dots(c), 0);

describe("Shell unread errors", () => {
  it("marks errors that arrived while another view was open", () =>
    scene("Requests", (s) => {
      s.shared(DashboardProvider, { ...initialState, failures: [failure] });
      expect(dots(s.root)).toBe(1);
    }));

  it("shows no marker for the errors the Errors view is showing", () =>
    scene("Errors", (s) => {
      s.shared(DashboardProvider, { ...initialState, failures: [failure] });
      expect(dots(s.root)).toBe(0);
    }));

  it("counts the errors the Errors view showed as seen once it is left", () => {
    const s = Story.start(Shell, { route: route("Errors") } as never)
      .shared(DashboardProvider, { ...initialState, failures: [failure] })
      .send(ShellMessage.ChangedRoute({ route: route("Requests") }));
    expect(s.model.seenFailure).toBe(3);
  });
});
