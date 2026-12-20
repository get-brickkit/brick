import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import * as React from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { SourceCode } from "@/components/source-code";

const processor = remark().use(remarkGfm).use(remarkRehype);

function Pre({ children }: React.ComponentProps<"pre">) {
  const code = React.Children.only(children) as React.ReactElement<{
    className?: string;
    children?: React.ReactNode;
  }>;
  const lang = /language-(\w+)/.exec(code.props.className ?? "")?.[1] ?? "text";
  return (
    <div className="lesson-code not-fumadocs-codeblock">
      <SourceCode
        code={String(code.props.children ?? "").trimEnd()}
        lang={lang}
      />
    </div>
  );
}

/** A lesson's Markdown as React. It renders synchronously, so the text is in the prerendered page. */
export function LessonText({ body }: { body: string }) {
  const element = React.useMemo(() => {
    const hast = processor.runSync(processor.parse(body));
    return toJsxRuntime(hast, {
      Fragment,
      jsx,
      jsxs,
      components: { pre: Pre },
    });
  }, [body]);
  return <div className="lesson-text">{element}</div>;
}
