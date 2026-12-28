import * as React from "react";

/** Links to the sections of a page. The one that is being read is marked. */
export function PageIndex({
  sections,
}: {
  sections: readonly { id: string; label: string }[];
}) {
  const [current, setCurrent] = React.useState<string | undefined>(
    sections[0]!.id,
  );
  React.useEffect(() => {
    const inBand = new Set<string>();
    // A section is being read while it crosses the line a third down the window.
    const seen = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries)
          if (isIntersecting) inBand.add(target.id);
          else inBand.delete(target.id);
        const first = sections.find(({ id }) => inBand.has(id));
        setCurrent(first?.id);
      },
      { rootMargin: "-33% 0px -66% 0px" },
    );
    for (const { id } of sections) {
      const element = document.getElementById(id);
      if (element) seen.observe(element);
    }
    return () => seen.disconnect();
  }, [sections]);
  return (
    <nav aria-label="On this page" className="page-index">
      <ul>
        {sections.map(({ id, label }) => (
          <li key={id}>
            <a
              href={`#${id}`}
              aria-current={current === id ? "location" : undefined}
            >
              {label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
