import * as React from "react";

import { SourceCode } from "@/components/source-code";
import { tourStops as stops } from "@/lib/home-tour-source";

/** One building block at a time: the code and what it serves. */
export function HomeTour() {
  const [active, setActive] = React.useState(0);
  return (
    <div className="home-tour">
      <div
        role="tablist"
        aria-label="Brick building blocks"
        className="tour-tabs"
      >
        {stops.map((stop, i) => (
          <button
            key={stop.id}
            type="button"
            role="tab"
            id={`tour-tab-${stop.id}`}
            aria-selected={active === i}
            aria-controls={`tour-panel-${stop.id}`}
            onClick={() => setActive(i)}
            className="tour-tab"
          >
            {stop.label}
          </button>
        ))}
      </div>
      {/* Panels stay mounted so each snippet is highlighted once. */}
      <div>
        {stops.map((stop, i) => (
          <div
            key={stop.id}
            role="tabpanel"
            id={`tour-panel-${stop.id}`}
            aria-labelledby={`tour-tab-${stop.id}`}
            hidden={active !== i}
            className="tour-panel"
          >
            <div className="tour-code">
              <SourceCode code={stop.code} />
            </div>
            <p className="tour-serves">
              <span>serves</span>
              {stop.serves.map((line) => (
                <code key={line}>{line}</code>
              ))}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
