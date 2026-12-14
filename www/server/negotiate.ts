const docsPath = /^\/(?:docs(?:\/.*)?)?$/;

type Event = {
  url: URL;
  req: Request & {
    runtime?: {
      cloudflare?: {
        env?: { ASSETS?: { fetch(request: Request): Promise<Response> } };
      };
    };
  };
  res: { headers: Headers };
};

// Cloudflare only: serve the prerendered page for a docs URL, or fall through
// to the server for markdown, unknown pages and non-GET methods.
export default async function negotiate(event: Event) {
  if (!docsPath.test(event.url.pathname)) return;
  event.res.headers.set("Vary", "Accept");
  if (event.req.method !== "GET" && event.req.method !== "HEAD") return;
  if (event.req.headers.get("accept")?.includes("text/markdown")) return;
  const response = await event.req.runtime?.cloudflare?.env?.ASSETS?.fetch(
    event.req,
  );
  if (!response || response.status === 404) return;
  const headers = new Headers(response.headers);
  headers.set("Vary", "Accept");
  return new Response(response.body, { status: response.status, headers });
}
