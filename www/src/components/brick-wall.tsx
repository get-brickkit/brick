import * as React from "react";

import { PauseIcon, PlayIcon } from "@/components/icons";
import { calls } from "@/lib/landing-content";

// The word BRICK, laid in running bond. Each cell of a letter is half a brick.
const LETTERS = [
  `11111111.
111111111
111...111
111...111
11111111.
11111111.
11111111.
111...111
111...111
111111111
11111111.`,
  `11111111.
111111111
111...111
111...111
111111111
11111111.
1111111..
111.111..
111..111.
111...111
111...111`,
  `111
111
111
111
111
111
111
111
111
111
111`,
  `.1111111.
111111111
111...111
111......
111......
111......
111......
111......
111...111
111111111
.1111111.`,
  `111...111
111..111.
111.111..
111111...
11111....
11111....
11111....
111111...
111.111..
111..111.
111...111`,
];

const CELL = 15;
const MORTAR = 1.6;
const ROWS = 11;

interface Laid {
  x: number;
  row: number;
  cells: number;
}

/** Fills each run of cells with whole bricks, and with a half where the bond or the letter ends. */
function lay(): { bricks: Laid[]; width: number } {
  const bricks: Laid[] = [];
  let left = 0;
  for (const letter of LETTERS) {
    const lines = letter.split("\n");
    lines.forEach((line, row) => {
      for (let x = 0; x < line.length;) {
        if (line[x] !== "1") {
          x++;
          continue;
        }
        const starts = (left + x + row) % 2 === 0;
        const cells = starts && line[x + 1] === "1" ? 2 : 1;
        bricks.push({ x: left + x, row, cells });
        x += cells;
      }
    });
    left += lines[0]!.length + 2;
  }
  return { bricks, width: left - 2 };
}

const { bricks, width } = lay();

/** A fixed shade for each brick, so the wall looks fired and not printed. */
const shade = ({ x, row }: Laid) => (x * 7 + row * 13 + x * row) % 4;

const EVERY_MS = 1300;
const SHOWN = 6;
/** How many bricks one call lights. */
const RUN = 4;

const at = (step: number) => calls[step % calls.length]!;

/** The name as a wall, beside an example of what an app does. Each line in the log lights a few bricks. */
export function BrickWall() {
  const wall = React.useRef<HTMLElement>(null);
  // The server draws the first lines, so the log is never empty.
  const [step, setStep] = React.useState(SHOWN - 1);

  const [paused, setPaused] = React.useState(false);

  React.useEffect(() => {
    const element = wall.current;
    if (
      !element ||
      paused ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const seen = new IntersectionObserver(([entry]) => {
      clearInterval(timer);
      if (entry!.isIntersecting)
        timer = setInterval(() => {
          if (!document.hidden) setStep((n) => n + 1);
        }, EVERY_MS);
    });
    seen.observe(element);
    return () => {
      clearInterval(timer);
      seen.disconnect();
    };
  }, [paused]);

  // A step far from the last one, so that the light jumps over the wall.
  const lit = (step * 53) % bricks.length;
  return (
    <figure ref={wall} className="brick-wall">
      <svg viewBox={`0 0 ${width * CELL} ${ROWS * CELL}`} aria-hidden="true">
        {bricks.map((brick, i) => (
          <rect
            key={`${brick.x}-${brick.row}`}
            x={brick.x * CELL + MORTAR / 2}
            y={brick.row * CELL + MORTAR / 2}
            width={brick.cells * CELL - MORTAR}
            height={CELL - MORTAR}
            data-shade={shade(brick)}
            data-lit={(i >= lit && i < lit + RUN) || undefined}
            style={{
              animationDelay: `${(ROWS - 1 - brick.row) * 55 + ((brick.x * 5) % 7) * 12}ms`,
            }}
          />
        ))}
      </svg>
      <figcaption>
        <p>
          An app at work
          <button
            type="button"
            aria-label={paused ? "Play the log" : "Pause the log"}
            onClick={() => setPaused(!paused)}
          >
            {paused ? (
              <PlayIcon className="size-4" />
            ) : (
              <PauseIcon className="size-4" />
            )}
          </button>
        </p>
        <ul aria-label="Examples of what a Brick app does">
          {Array.from({ length: SHOWN }, (_, i) => step - SHOWN + 1 + i).map(
            (n) => (
              <li key={n}>
                <span>{at(n).kind}</span>
                <code>{at(n).what}</code>
              </li>
            ),
          )}
        </ul>
      </figcaption>
    </figure>
  );
}
