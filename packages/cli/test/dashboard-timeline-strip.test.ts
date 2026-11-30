import { describe, expect, it } from "bun:test";
import { Effect, Stream } from "effect";
import { TrackPointer } from "../dashboard/components/timeline-strip";

/** A strip's node that records the pointers it was told to capture. */
const strip = () => {
  const node = new EventTarget() as EventTarget & {
    captured: number[];
    setPointerCapture: (id: number) => void;
    getBoundingClientRect: () => { left: number; width: number };
  };
  node.captured = [];
  node.setPointerCapture = (id) => void node.captured.push(id);
  node.getBoundingClientRect = () => ({ left: 0, width: 100 });
  return node;
};

/** Mounts `TrackPointer` on a node, presses the pointer on it, and stops. */
const press = async (
  brushable: boolean,
  changes: Stream.Stream<{ brushable: boolean }> = Stream.empty,
) => {
  const node = strip();
  const seen: unknown[] = [];
  const fiber = Effect.runFork(
    Effect.scoped(
      TrackPointer({ brushable }).run(
        node as never,
        { brushable },
        changes,
        (event) => Effect.sync(() => void seen.push(event)),
      ),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  node.dispatchEvent(
    Object.assign(new Event("pointerdown"), { pointerId: 7, clientX: 25 }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  fiber.interruptUnsafe();
  return { captured: node.captured, seen };
};

describe("TrackPointer", () => {
  it("captures the pointer on a strip that can be brushed", async () => {
    const { captured, seen } = await press(true);
    expect(captured).toEqual([7]);
    expect(seen).toEqual([{ kind: "pressed", at: 0.25 }]);
  });

  it("leaves the pointer alone on a strip that cannot be brushed, but still reports the press", async () => {
    const { captured, seen } = await press(false);
    expect(captured).toEqual([]);
    expect(seen).toEqual([{ kind: "pressed", at: 0.25 }]);
  });

  it("follows the strip becoming brushable while it is mounted", async () => {
    const { captured } = await press(false, Stream.make({ brushable: true }));
    expect(captured).toEqual([7]);
  });
});
