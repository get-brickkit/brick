import * as React from "react";

import { BrickFront } from "@/components/brick-art";
import { DitherCanvas, type Field } from "@/components/pixel-field";

const REDUCED = "(prefers-reduced-motion: reduce)";

function subscribeReduced(notify: () => void) {
  const query = matchMedia(REDUCED);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

const surfaces = ["route", "client", "openapi", "function"];

// Glow gathers under the source brick and thins out toward the edges.
const field: Field = (x, y) =>
  Math.exp(-(((x - 0.5) / 0.4) ** 2)) * (1 - y) ** 1.2 * 0.7;

/** One definition feeding four surfaces. Motion starts off under reduced motion. */
export function ManifestoDiagram() {
  const reduced = React.useSyncExternalStore(
    subscribeReduced,
    () => matchMedia(REDUCED).matches,
    () => false,
  );
  const [choice, setChoice] = React.useState<boolean | null>(null);
  const motion = choice ?? !reduced;

  return (
    <figure className="manifesto-diagram" data-motion={motion || undefined}>
      <DitherCanvas field={field} className="manifesto-dither" />
      <div className="diagram-source">
        <BrickFront label="action" />
      </div>
      <svg
        className="diagram-lines"
        viewBox="0 0 400 64"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {[50, 150, 250, 350].map((x) => (
          <path
            key={x}
            d={`M200 0 C200 40 ${x} 24 ${x} 64`}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      <ul className="diagram-surfaces">
        {surfaces.map((label) => (
          <li key={label}>
            <BrickFront label={label} />
          </li>
        ))}
      </ul>
      <figcaption>
        <span>1 definition, {surfaces.length} surfaces</span>
        <button
          type="button"
          aria-pressed={!motion}
          onClick={() => setChoice(!motion)}
        >
          Motion {motion ? "off" : "on"}
        </button>
      </figcaption>
    </figure>
  );
}
