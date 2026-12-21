import * as React from "react";
import { codeToHtml } from "shiki";

import { codeThemes } from "@/lib/code-theme";

/** Highlight actual source inside the site's plain code layout. */
export function SourceCode({
  code,
  lang = "ts",
  lineClasses,
}: {
  code: string;
  lang?: string;
  /** A class for each line, by index, such as the added and removed lines of a diff. */
  lineClasses?: readonly (string | undefined)[];
}) {
  const classes = lineClasses?.join(" ");
  const [html, setHtml] = React.useState("");
  React.useEffect(() => {
    let active = true;
    setHtml("");
    codeToHtml(code, {
      lang,
      themes: codeThemes,
      defaultColor: false,
      transformers: lineClasses
        ? [
            {
              line(node, line) {
                const name = lineClasses[line - 1];
                if (name) this.addClassToHast(node, name);
              },
            },
          ]
        : [],
    })
      .then((result) => {
        if (active) setHtml(result);
      })
      // An unsupported lang rejects; the plain <pre> below stays.
      .catch(() => {});
    return () => {
      active = false;
    };
    // `classes` stands for `lineClasses`, which callers may build on every render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [code, lang, classes]);
  return html ? (
    <div
      className="home-code not-fumadocs-codeblock"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : (
    <pre className="font-mono text-[13px] leading-[1.7] text-foreground">
      <code>{code}</code>
    </pre>
  );
}
