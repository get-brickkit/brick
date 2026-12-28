import * as React from "react";

import { BrandFiles } from "@/components/brand-files";
import { knot, knotBox } from "@/lib/brand";
import { wordmark } from "@/lib/brand-wordmark";

const [boxX, boxY, boxWidth, boxHeight] = wordmark.lockupBox
  .split(" ")
  .map(Number) as [number, number, number, number];
/** The clear space on every side: a quarter of the symbol's width. */
const clear = knotBox.width / 4;
const right = boxX + boxWidth;
const bottom = boxY + boxHeight;
const symbolRight = knotBox.x + knotBox.width;
/** Longer than any screen. The stage cuts the guides at its edge. */
const FAR = 9000;

const guides = [
  ...[boxX, symbolRight, right].map(
    (x) => `M${x} ${boxY - FAR}V${bottom + FAR}`,
  ),
  ...[boxY, bottom].map((y) => `M${boxX - FAR} ${y}H${right + FAR}`),
];

const logos = [
  { file: "symbol", name: "Symbol", width: 889, height: 924 },
  { file: "wordmark", name: "Wordmark", ...wordmark.size },
];

/** The logo, as large as the screen lets it be. Its two pieces slide together when the page opens. */
export function BrandLogos({ children }: { children: React.ReactNode }) {
  const [paper, setPaper] = React.useState(false);
  const [guided, setGuided] = React.useState(false);
  const [apart, setApart] = React.useState(false);
  const color = paper ? "ink" : "white";
  const files = (file: string) =>
    [
      { label: "SVG", href: `/brand/logos/${file}-${color}.svg` },
      { label: "PNG", href: `/brand/logos/${file}-${color}.png` },
    ] as const;
  return (
    <section aria-label="Logos" data-paper={paper || undefined}>
      <div className="brand-first">
        {children}
        <div className="brand-stage">
          <svg
            viewBox={`${boxX - clear} ${boxY - clear} ${boxWidth + clear * 2} ${boxHeight + clear * 2}`}
            role="img"
            aria-label="The Brick logo: an angular knot beside the name brick"
            data-guided={guided || undefined}
            data-apart={apart || undefined}
          >
            <g className="brand-guides" aria-hidden="true">
              {guides.map((d) => (
                <path key={d} d={d} pathLength={1} />
              ))}
              <rect
                x={boxX - clear}
                y={boxY - clear}
                width={boxWidth + clear * 2}
                height={boxHeight + clear * 2}
              />
              <text x={boxX - clear / 2} y={boxY + boxHeight / 2}>
                ¼
              </text>
              <text x={right + clear / 2} y={boxY + boxHeight / 2}>
                ¼
              </text>
            </g>
            <g fill="currentColor">
              <path className="brand-piece-left" d={knot.left} />
              <path className="brand-piece-right" d={knot.right} />
              <g className="brand-word">
                <path transform={wordmark.beside} d={wordmark.path} />
              </g>
            </g>
          </svg>
          <div role="group" aria-label="Look at the logo">
            <Toggle on={guided} set={setGuided}>
              Guides
            </Toggle>
            <Toggle on={apart} set={setApart}>
              Take it apart
            </Toggle>
            <Toggle on={paper} set={setPaper}>
              Ink on paper
            </Toggle>
          </div>
        </div>
        <BrandFiles name="Logo" files={files("lockup")} />
      </div>
      <div className="brand-two">
        {logos.map(({ file, name, width, height }) => (
          <div key={file}>
            <div className="brand-tile">
              <img
                src={`/brand/logos/${file}-${color}.svg`}
                width={width}
                height={height}
                alt={`Brick ${name.toLowerCase()}`}
              />
            </div>
            <BrandFiles name={name} files={files(file)} />
          </div>
        ))}
      </div>
    </section>
  );
}

function Toggle({
  on,
  set,
  children,
}: {
  on: boolean;
  set: (on: boolean) => void;
  children: string;
}) {
  return (
    <button type="button" aria-pressed={on} onClick={() => set(!on)}>
      {children}
    </button>
  );
}
