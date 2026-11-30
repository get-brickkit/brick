/*
 * Markdown as Effect UI views, for the descriptions in an OpenAPI document
 * (operations, parameters, schema fields, responses). `marked` only lexes: the
 * tokens become `h` elements, so no HTML string is ever inserted into the page
 * and the document's own `<script>` is just text. Raw HTML in a description is
 * shown as the text it is; links keep to http(s), mailto, in-page ones and this site's own paths (not `//host`, which leaves it).
 *
 * The result has no font size of its own: it takes the surrounding text's.
 */
import type { Html } from "@effect/ui/html";
import { Lexer, type Token, type Tokens } from "marked";

const safeHref = (href: string): string | undefined =>
  /^(https?:|mailto:|#|\/(?![/\\]))/i.test(href) ? href : undefined;

/** The plain text of tokens, for a link's label when it has none and for alt text. */
const plain = (tokens: ReadonlyArray<Token> | undefined): string =>
  (tokens ?? [])
    .map((token) =>
      "tokens" in token && token.tokens
        ? plain(token.tokens)
        : "text" in token
          ? String(token.text)
          : "",
    )
    .join("");

const INLINE_CODE =
  "rounded-sm bg-muted px-1 py-px font-mono text-[0.85em] text-foreground";

export function Markdown<M>(h: Html.H<M>, source: string) {
  const inline = (tokens: ReadonlyArray<Token> | undefined): unknown[] =>
    (tokens ?? []).map((token, index): unknown => {
      const key = String(index);
      switch (token.type) {
        case "strong":
          return h.strong
            .key(key)
            .class("font-semibold text-foreground")
            .children(inline((token as Tokens.Strong).tokens) as never);
        case "em":
          return h.em
            .key(key)
            .children(inline((token as Tokens.Em).tokens) as never);
        case "del":
          return h.del
            .key(key)
            .children(inline((token as Tokens.Del).tokens) as never);
        case "codespan":
          return h.code
            .key(key)
            .class(INLINE_CODE)
            .children((token as Tokens.Codespan).text);
        case "br":
          return h.br.key(key);
        case "link": {
          const link = token as Tokens.Link;
          const href = safeHref(link.href);
          const label = inline(link.tokens) as never;
          return href === undefined
            ? h.span.key(key).children(label)
            : h.a
                .key(key)
                .attr("href", href)
                .attr("target", href.startsWith("http") ? "_blank" : undefined)
                .attr(
                  "rel",
                  href.startsWith("http") ? "noreferrer noopener" : undefined,
                )
                .class(
                  "font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground",
                )
                .children(label);
        }
        case "image":
          return (token as Tokens.Image).text;
        case "escape":
        case "text":
        case "html":
        default: {
          const text = token as Tokens.Text;
          return "tokens" in text && text.tokens
            ? inline(text.tokens)
            : "text" in token
              ? String(token.text)
              : token.raw;
        }
      }
    });

  const block = (tokens: ReadonlyArray<Token>): unknown[] =>
    tokens
      .filter((token) => token.type !== "space")
      .map((token, index): unknown => {
        const key = String(index);
        switch (token.type) {
          case "heading": {
            const heading = token as Tokens.Heading;
            return h.p
              .key(key)
              .class("font-semibold text-foreground")
              .children(inline(heading.tokens) as never);
          }
          case "paragraph":
            return h.p
              .key(key)
              .class("leading-relaxed")
              .children(inline((token as Tokens.Paragraph).tokens) as never);
          case "code": {
            const code = token as Tokens.Code;
            return h.pre
              .key(key)
              .class(
                "overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs leading-[18px] text-foreground",
              )
              .children(h.code(code.text));
          }
          case "blockquote":
            return h.blockquote
              .key(key)
              .class("border-l-2 pl-3 text-muted-foreground italic")
              .children(block((token as Tokens.Blockquote).tokens) as never);
          case "list": {
            const list = token as Tokens.List;
            return h[list.ordered ? "ol" : "ul"]
              .key(key)
              .class(
                "flex flex-col gap-1 pl-5",
                list.ordered ? "list-decimal" : "list-disc",
              )
              .children(
                list.items.map((item, position) =>
                  h.li
                    .key(String(position))
                    .class("[&>p]:inline")
                    .children(block(item.tokens) as never),
                ) as never,
              );
          }
          case "text": {
            // A tight list item's text: inline content with no paragraph of its own.
            const text = token as Tokens.Text;
            return h.span
              .key(key)
              .class("leading-relaxed")
              .children(
                (text.tokens ? inline(text.tokens) : [text.text]) as never,
              );
          }
          case "hr":
            return h.hr.key(key);
          case "table": {
            const table = token as Tokens.Table;
            return h.div
              .key(key)
              .class("overflow-x-auto rounded-lg border")
              .children(
                h.table.class("w-full text-xs").children(
                  h.thead.children(
                    h.tr.children(
                      table.header.map((cell, position) =>
                        h.th
                          .key(String(position))
                          .class(
                            "border-b bg-muted/40 px-2 py-1.5 text-left font-medium",
                          )
                          .children(inline(cell.tokens) as never),
                      ) as never,
                    ),
                  ),
                  h.tbody.children(
                    table.rows.map((row, rowIndex) =>
                      h.tr.key(String(rowIndex)).children(
                        row.map((cell, position) =>
                          h.td
                            .key(String(position))
                            .class(
                              "border-b px-2 py-1.5 align-top last:border-b-0",
                            )
                            .children(inline(cell.tokens) as never),
                        ) as never,
                      ),
                    ) as never,
                  ),
                ),
              );
          }
          default:
            // Raw HTML and anything else: the text, not the markup.
            return h.p
              .key(key)
              .class("leading-relaxed whitespace-pre-wrap")
              .children(plain([token]) || token.raw);
        }
      });

  return h.div
    .class("flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]")
    .children(block(new Lexer({ gfm: true }).lex(source)) as never);
}
