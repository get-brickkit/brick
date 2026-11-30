import { describe, expect, it } from "bun:test";
import { Html } from "@effect/ui/html";
import { HtmlServer } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { Markdown } from "../dashboard/markdown";

const Host = Html.component({
  name: "MarkdownHost",
  props: Schema.Struct({ source: Schema.String }),
  model: Schema.Null,
  message: Schema.Literal("Noop"),
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => Markdown(h, h.props.source),
});

const render = (source: string): Promise<string> =>
  Effect.runPromise(
    Effect.scoped(HtmlServer.renderToHtml(Host, { source })).pipe(
      Effect.map((rendered) => rendered.html),
    ) as Effect.Effect<string>,
  );

describe("Markdown", () => {
  it("renders emphasis, code, lists and links as elements", async () => {
    const html = await render(
      "Look up **one user** by `id`.\n\n- first\n- second\n\n[docs](https://brickkit.dev)",
    );
    expect(html).toContain("<strong");
    expect(html).toContain("one user</strong>");
    expect(html).toContain("<code");
    expect(html).toContain("<ul");
    expect(html.match(/<li/g)?.length).toBe(2);
    expect(html).toContain('href="https://brickkit.dev"');
    expect(html).toContain('rel="noreferrer noopener"');
  });

  it("keeps inline code, emphasis and links inside list items", async () => {
    const html = await render(
      "- returns `404` when missing\n- see [docs](https://brickkit.dev)\n- **bold** item",
    );
    expect(html.match(/<li/g)?.length).toBe(3);
    expect(html).toMatch(/<li[^>]*>.*<code[^>]*>404<\/code>/);
    expect(html).toContain('href="https://brickkit.dev"');
    expect(html).toContain("bold</strong>");
    expect(html).not.toContain("&lt;");
  });

  it("renders a fenced block as pre and code", async () => {
    const html = await render("```ts\nconst a = 1\n```");
    expect(html).toContain("<pre");
    expect(html).toContain("const a = 1");
  });

  it("drops protocol-relative links, which leave the site without noopener", async () => {
    const html = await render(
      "[a](//evil.example) [b](/\\evil.example) [c](/pages/1)",
    );
    expect(html).not.toContain("evil.example");
    expect(html).toContain('href="/pages/1"');
  });

  it("shows raw HTML as text and drops unsafe links", async () => {
    const html = await render(
      "<script>alert(1)</script>\n\n[x](javascript:alert(1))",
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;script&gt;");
  });
});
