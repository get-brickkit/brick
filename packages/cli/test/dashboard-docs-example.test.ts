import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { HtmlServer } from "@effect/ui/html";
import { Effect } from "effect";
import { DocsContent } from "../dashboard/components/docs/DocsContent";
import { builtinComponents } from "../dashboard/components/docs/docs-components";
import { componentsOf } from "../dashboard/docs-runtime";
import { openDocs } from "../src/dev-docs";

describe("the pages example's own docs component", () => {
  it("draws Endpoint with the method, path and note it was given", async () => {
    const example = componentsOf(
      await import("../../../examples/pages/docs/components"),
    );
    const opened = await openDocs({
      base: join(import.meta.dir, "../../../examples/pages/docs"),
      documentation: { dir: "." },
      warn: () => {},
    });
    if (opened.status !== "ready") throw new Error(JSON.stringify(opened));
    try {
      const compiled = (await opened.docs.page(["architecture"]))!;
      const { html } = await Effect.runPromise(
        HtmlServer.renderToHtml(DocsContent, {
          path: compiled.path,
          slugs: compiled.slugs,
          code: compiled.code,
          headings: compiled.toc,
          components: { ...builtinComponents, ...example },
          anchor: null,
        }),
      );
      expect(html).not.toContain("failed to render");
      expect(html).toContain("/api/pages/page/query");
      expect(html).toContain("List the caller");
    } finally {
      opened.docs.close();
    }
  });
});
