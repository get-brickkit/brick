import * as React from "react";

/**
 * A drag handle between two panes. `onMove` gets the pointer's place in the
 * parent as a share of its size, from 0 to 1. The arrow keys move it by 2%.
 */
export function Splitter({
  orientation,
  value,
  onMove,
  label,
  className = "",
}: {
  readonly orientation: "vertical" | "horizontal";
  /** The current share, 0 to 1, for the keyboard. */
  readonly value: number;
  readonly onMove: (share: number) => void;
  readonly label: string;
  readonly className?: string;
}) {
  const vertical = orientation === "vertical";
  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.buttons !== 1) return;
    const rect = event.currentTarget.parentElement!.getBoundingClientRect();
    onMove(
      vertical
        ? (event.clientX - rect.left) / rect.width
        : (event.clientY - rect.top) / rect.height,
    );
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuenow={Math.round(value * 100)}
      aria-valuemin={20}
      aria-valuemax={80}
      onPointerDown={(event) =>
        event.currentTarget.setPointerCapture(event.pointerId)
      }
      onPointerMove={drag}
      onKeyDown={(event) => {
        const back = vertical ? "ArrowLeft" : "ArrowUp";
        const forward = vertical ? "ArrowRight" : "ArrowDown";
        if (event.key === back) onMove(value - 0.02);
        else if (event.key === forward) onMove(value + 0.02);
        else return;
        event.preventDefault();
      }}
      className={`bg-border transition-colors hover:bg-gopher focus-visible:bg-gopher active:bg-gopher ${
        vertical ? "cursor-col-resize" : "cursor-row-resize"
      } touch-none ${className}`}
    />
  );
}
