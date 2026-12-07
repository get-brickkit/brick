import { describe, expect, test } from "bun:test";
import {
  assertRendered,
  renderDocsMarkdown,
} from "../scripts/check-docs-markdown";
import { blogPrompt } from "../src/lib/blog-prompt";

describe("documentation markdown", () => {
  test("flattens code tabs without losing examples", () => {
    expect(
      renderDocsMarkdown(`<Tabs items={["Bun", "npm"]}>
<Tab title="Bun">

\`\`\`bash
bun add @brickkit/core
\`\`\`

</Tab>
<Tab title="npm">

\`\`\`bash
npm install @brickkit/core
\`\`\`

</Tab>
</Tabs>`),
    ).toBe(
      "**Bun**\n\n```bash\nbun add @brickkit/core\n```\n\n**npm**\n\n```bash\nnpm install @brickkit/core\n```\n",
    );
  });

  test("renders the quickstart's commands and routes", async () => {
    const markdown = renderDocsMarkdown(
      await Bun.file(
        new URL("../content/docs/(docs)/quickstart.mdx", import.meta.url),
      ).text(),
    );
    expect(markdown).toContain(
      "bun add @brickkit/core effect drizzle-orm@1.0.0-rc.6 @effect/sql-sqlite-bun",
    );
    expect(markdown).toContain("GET    /api/greetings/hello");
  });

  test("keeps the tutorial's steps and links", async () => {
    const markdown = renderDocsMarkdown(
      await Bun.file(
        new URL("../content/docs/(docs)/tutorial.mdx", import.meta.url),
      ).text(),
    );
    expect(markdown).toContain("## 1. Create the project");
    expect(markdown).toContain(
      "[Services and actions](/docs/services-and-actions)",
    );
  });

  test("renders exported schema fields with constraints and escaped cells", () => {
    const markdown = renderDocsMarkdown(`export const fields = [
      { name: "id", type: "text", description: "a|b", isPrimaryKey: true, isUnique: true },
      { name: "parent_id", type: "text", description: "Parent", references: { table: "parents", field: "id" }, isOptional: true },
      { name: "count", type: "integer", description: "Count", defaultValue: 0 },
      { name: "enabled", type: "boolean", description: "Enabled", defaultValue: false },
    ];

<DatabaseTable name="children" fields={fields} />`);
    expect(markdown).toContain("#### Table Name: `children`");
    expect(markdown.replace(/ +/g, " ")).toContain(
      "| Field | Type | Description |",
    );
    expect(markdown).toContain("a\\|b PK Unique");
    expect(markdown).toContain(
      "[FK: parents.id](#table-name-parents) Optional",
    );
    expect(markdown).toContain("Default: 0");
    expect(markdown).toContain("Default: false");
    expect(markdown).not.toContain("export const");
  });

  test("renders inline schema fields without evaluating JavaScript", () => {
    const markdown = renderDocsMarkdown(
      '<DatabaseTable name="counts" fields={[{ name: "count", type: "integer", description: "Count", defaultValue: -1 }]} />',
    );
    expect(markdown).toContain("Default: -1");
    expect(() =>
      renderDocsMarkdown('<DatabaseTable name="bad" fields={getFields()} />'),
    ).toThrow("static field values");
    expect(() =>
      renderDocsMarkdown('<DatabaseTable name="bad" fields={missingFields} />'),
    ).toThrow("static field values");
    expect(() =>
      renderDocsMarkdown(
        '<DatabaseTable name="bad" fields={[{ name: "id" }]} />',
      ),
    ).toThrow();
  });

  test("renders callouts and linked cards without JSX", () => {
    const markdown = renderDocsMarkdown(`<Callout title="Registration">

Import your services.

</Callout>
<Card title="Tools" href="/docs/tools">

Define a tool.

</Card>`);
    expect(markdown).toContain("> Registration\n> \n> Import your services.");
    expect(markdown).toContain("[Tools](/docs/tools)");
    expect(markdown).toContain("Define a tool.");
  });

  test("fails instead of silently losing dynamic or unsupported content", () => {
    expect(() => renderDocsMarkdown("<UnknownWidget />")).toThrow("renderer");
    expect(() => renderDocsMarkdown("{someRuntimeValue}")).toThrow(
      "dynamic expressions",
    );
    expect(() => renderDocsMarkdown('<DatabaseTable name="bad" />')).toThrow(
      "fields array",
    );
  });

  test("preserves code containing JSX and removes MDX imports", () => {
    expect(
      renderDocsMarkdown(
        'import { Widget } from "./widget";\n\n```tsx\n<Widget />\n```',
      ).trim(),
    ).toBe("```tsx\n<Widget />\n```");
  });
});

describe("assertRendered", () => {
  test("refuses a JSX element that is still in the served Markdown", () => {
    expect(() =>
      assertRendered('<Tabs items={["a"]}>\n<Tab value="a">'),
    ).toThrow("Unrendered <Tabs");
    expect(() =>
      assertRendered('<DatabaseTable name="t" fields={[{"name":"id"}]} />'),
    ).toThrow("Unrendered <DatabaseTable");
  });

  test("lets braces, angle brackets and code through", () => {
    assertRendered(
      "A `<Tabs>` in code, {braces} in prose, and a < b.\n\n```tsx\n<Tabs />\n```\n",
    );
  });
});

describe("blog prompt", () => {
  test("opens with the preamble and keeps the post's code blocks", () => {
    const prompt = blogPrompt(
      "How to add a thing",
      renderDocsMarkdown(`<Callout title="Heads up">Bun only.</Callout>

## Step 1

\`\`\`ts
export const thing = 1;
\`\`\`
`),
    );
    expect(prompt).toStartWith("You are working in my project.");
    expect(prompt).toContain(
      "`bunx brick lint`, `bunx tsc --noEmit` and `bun test`",
    );
    expect(prompt).toContain("# How to add a thing");
    expect(prompt).toContain("```ts\nexport const thing = 1;\n```");
    expect(prompt).toContain("> Heads up");
    expect(prompt).not.toContain("<Callout");
  });
});
