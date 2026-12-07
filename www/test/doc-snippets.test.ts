import { describe, expect, test } from "bun:test";
import { renderDocsMarkdown } from "../scripts/check-docs-markdown";
import { checkSnippets, extractSnippets } from "../scripts/check-doc-snippets";

const page = (front: string, body: string) =>
  `---\ntitle: T\n${front}---\n\n${body}`;

describe("extractSnippets", () => {
  test("ignores a page that has not opted in", () => {
    expect(
      extractSnippets("a.mdx", page("", "```ts\nconst a = 1;\n```\n")),
    ).toEqual([]);
  });

  test("takes ts and tsx blocks, and skips nocheck and other languages", () => {
    const body = [
      "```ts",
      "const a = 1;",
      "```",
      "",
      '```tsx title="x.tsx"',
      "const b = <div />;",
      "```",
      "",
      "```ts nocheck",
      "const c: number = 'no';",
      "```",
      "",
      "```bash",
      "bun add @brickkit/core",
      "```",
      "",
    ].join("\n");
    const found = extractSnippets("a.mdx", page("snippets: checked\n", body));
    expect(found.map((s) => [s.ext, s.line, s.code])).toEqual([
      ["ts", 6, "const a = 1;"],
      ["tsx", 10, "const b = <div />;"],
    ]);
  });

  test("leaves a draft alone", () => {
    expect(
      extractSnippets(
        "a.mdx",
        page("snippets: checked\ndraft: true\n", "```ts\nlet a: 1 = 2;\n```\n"),
      ),
    ).toEqual([]);
  });

  test("splits hidden setup from the shown code", () => {
    const [snippet] = extractSnippets(
      "a.mdx",
      page(
        "snippets: checked\n",
        "```ts\nconst hidden = 1;\n// ---cut---\nconst shown = hidden;\n```\n",
      ),
    );
    expect(snippet?.setup).toBe("const hidden = 1;");
    expect(snippet?.code).toBe("const shown = hidden;");
  });
});

describe("checkSnippets", () => {
  const snippets = (body: string) =>
    extractSnippets(
      "/www/content/docs/a.mdx",
      page("snippets: checked\n", body),
    );

  test("passes valid code, including an effect import and hidden setup", async () => {
    expect(
      await checkSnippets(
        snippets(
          [
            "```ts",
            'import { Effect } from "effect";',
            "export const hello = Effect.succeed(1);",
            "```",
            "",
            "```ts",
            "const hidden = 1;",
            "// ---cut---",
            "const shown: number = hidden;",
            "```",
            "",
          ].join("\n"),
        ),
      ),
    ).toEqual([]);
  });

  test("reports a type error at its line in the page", async () => {
    const errors = await checkSnippets(
      snippets(
        "Text.\n\n```ts\nconst ok = 1;\nconst bad: number = 'x';\n```\n",
      ),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("content/docs/a.mdx:10 TS2322");
  });

  test("keeps the blocks apart: one block does not see another's names", async () => {
    const errors = await checkSnippets(
      snippets("```ts\nconst a = 1;\n```\n\n```ts\nconsole.log(a);\n```\n"),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("TS2304");
  });

  test("does not run tsc when there is nothing to check", async () => {
    expect(await checkSnippets([])).toEqual([]);
  });
});

describe("hidden setup in the rendered page", () => {
  test("the Markdown twin shows only what follows the cut marker", () => {
    expect(
      renderDocsMarkdown(
        '```ts title="a.ts"\nconst a = 1;\n// ---cut---\nconst b = a;\n```\n',
      ),
    ).toBe('```ts title="a.ts"\nconst b = a;\n```\n');
  });
});
