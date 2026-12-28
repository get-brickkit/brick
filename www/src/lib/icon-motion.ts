import { useEffect } from "react";

/** The motions are drawn at a calm pace, and play faster than that. */
const PACE = 1.5;

/**
 * Plays the icons of the link or button under the pointer. `icons.css` runs
 * them while the element has `data-motion`. It keeps that until the last one
 * has ended, so a pointer that leaves early does not cut a motion off.
 */
function play(event: MouseEvent | FocusEvent) {
  if (!(event.target instanceof Element)) return;
  const row = event.target.closest("a, button");
  if (
    !row ||
    row.hasAttribute("data-motion") ||
    !row.querySelector("[data-icon]")
  )
    return;
  // From one part of the link to another is not a new visit.
  if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget))
    return;
  row.setAttribute("data-motion", "");
  const motions = row.getAnimations({ subtree: true }).filter((animation) => {
    const element = (animation.effect as KeyframeEffect | null)?.target;
    return (
      element?.closest("[data-icon]") &&
      animation.effect?.getTiming().iterations !== Infinity
    );
  });
  for (const motion of motions) motion.playbackRate = PACE;
  void Promise.allSettled(motions.map((motion) => motion.finished)).then(() =>
    row.removeAttribute("data-motion"),
  );
}

/** Moves an icon when a pointer or the keyboard comes to its link or button. */
export function useIconMotion() {
  useEffect(() => {
    document.addEventListener("mouseover", play);
    document.addEventListener("focusin", play);
    return () => {
      document.removeEventListener("mouseover", play);
      document.removeEventListener("focusin", play);
    };
  }, []);
}
