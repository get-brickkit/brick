import defaultMdxComponents from "@fumadocs/base-ui/mdx";
import type { MDXComponents } from "mdx/types";
import { Tab, Tabs } from "@fumadocs/base-ui/components/tabs";
import { Step, Steps } from "@fumadocs/base-ui/components/steps";
import { DatabaseTable } from "./database-table";
import { CodeBlockPre } from "./code-block";
import { Mermaid } from "./mermaid";

export function getMDXComponents() {
  return {
    ...defaultMdxComponents,
    pre: CodeBlockPre,
    Tab,
    Tabs,
    Step,
    Steps,
    DatabaseTable,
    Mermaid,
  } satisfies MDXComponents;
}

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
