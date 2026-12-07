import defaultMdxComponents from "@fumadocs/base-ui/mdx";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import { DatabaseTable } from "./database-table";
import { Card, Cards } from "./card";
import { CodeBlockPre } from "./code-block";
import { Mermaid } from "./mermaid";
import { Annotate } from "@/registry/default/annotate/annotate";
import { Callout } from "@/registry/default/callout/callout";
import { Endpoint } from "@/registry/default/endpoint/endpoint";
import { Env } from "@/registry/default/env/env";
import { Step, Steps } from "@/registry/default/steps/steps";
import { Terminal } from "@/registry/default/terminal/terminal";

// The mdxcn figures find a code block by the name of its component, so this one
// is called `Pre`.
function Pre(props: ComponentProps<"pre">) {
  return <CodeBlockPre {...props} />;
}

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    pre: Pre,
    Tab,
    Tabs,
    Annotate,
    Callout,
    Endpoint,
    Env,
    Step,
    Steps,
    Terminal,
    DatabaseTable,
    Card,
    Cards,
    Mermaid,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
