/** An OpenAPI document as plain JSON. */
export type OpenApiDocument = Record<string, unknown>;

/** An extra OpenAPI document for the API reference, such as Better Auth's. */
export interface ReferenceDocument {
  /** Name in the reference's list of documents. */
  title: string;
  /** The document, or a function returning it; called each time the app starts. */
  document:
    | OpenApiDocument
    | (() => OpenApiDocument | Promise<OpenApiDocument>);
}

/** A named OpenAPI document ready to render. */
export interface ApiDocument {
  title: string;
  document: OpenApiDocument;
}

/** Developer documentation for the `brick dev` dashboard. */
export interface DocumentationOptions {
  /**
   * Folder of `.md`/`.mdx` pages. A relative path starts at the folder of the
   * app entry, as it reads in the file that sets it.
   */
  dir: string;
  /**
   * Module whose exports are React components for MDX, added to the built-in
   * ones; a relative path starts where `dir` does. A default export or a
   * `components` export holds the name-to-component map. The dashboard bundles
   * it, so it may import anything the project has.
   */
  components?: string;
}

export interface ReferenceOptions {
  /** Also serve a standalone Scalar page here. Without a path, no page is served. */
  path?: string;
  title?: string;
  specUrl?: string;
  /** More OpenAPI documents for the `brick dev` dashboard's APIs view. */
  documents?: ReferenceDocument[];
}

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");

/** Renders the Scalar API reference page for the given OpenAPI URL. */
export function scalarDocsHTML(specUrl: string, title: string): string {
  return `<!doctype html>
<html>
  <head>
    <title>${escapeHtml(title)} — API Reference</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/svg+xml" href="https://scalar.com/favicon.svg" />
    <style>
      body { margin: 0; padding: 0; height: 100vh; }
    </style>
  </head>
  <body>
    <script
      id="api-reference"
      data-url="${escapeHtml(specUrl)}"
      data-configuration='{"theme": "purple", "layout": "modern"}'
      src="https://cdn.jsdelivr.net/npm/@scalar/api-reference">
    </script>
  </body>
</html>`;
}

/** Renders the Swagger UI page. */
export function swaggerDocsHTML(specUrl: string, title: string): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <title>${escapeHtml(title)} — Swagger UI</title>
    <link rel="stylesheet" type="text/css" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css" />
    <style>
      html { box-sizing: border-box; overflow: -moz-scrollbars-vertical; overflow-y: scroll; }
      *, *:before, *:after { box-sizing: inherit; }
      body { margin:0; background: #fafafa; }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js" charset="UTF-8"></script>
    <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-standalone-preset.js" charset="UTF-8"></script>
    <script>
    window.onload = function() {
      SwaggerUIBundle({
        url: ${JSON.stringify(specUrl).replaceAll("<", "\\u003c")},
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIStandalonePreset
        ],
        plugins: [
          SwaggerUIBundle.plugins.DownloadUrl
        ],
        layout: "StandaloneLayout"
      });
    };
    </script>
  </body>
</html>`;
}

/**
 * The `documentation` option as the folder it names (`{ dir }`), kept in
 * `app.definition` for the dashboard.
 *
 * @throws When it names no folder.
 */
export function normalizeDocumentation(
  documentation: string | DocumentationOptions | undefined,
): DocumentationOptions | undefined {
  if (documentation === undefined) return undefined;
  const options =
    typeof documentation === "string" ? { dir: documentation } : documentation;
  if (typeof options.dir !== "string" || options.dir === "")
    throw new Error("Brick: documentation needs a folder, such as './docs'.");
  return Object.freeze({
    dir: options.dir,
    ...(options.components ? { components: options.components } : {}),
  });
}
