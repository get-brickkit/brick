import { SendIcon } from "lucide-react";
import * as React from "react";
import { SourceCode } from "@/components/source-code";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Route } from "@/tutorial/protocol";
import type { Response } from "@/tutorial/runtime";

export type Send = (
  method: string,
  path: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
) => Promise<Response>;

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];

const field =
  "h-8 border border-border bg-background px-2 font-mono text-xs outline-none focus-visible:border-ring";

/** `name: value` per line, to a header map. A line without a colon is ignored. */
function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0)
      // Lowercase, so a typed Content-Type replaces the default instead of joining it.
      headers[line.slice(0, colon).trim().toLowerCase()] = line
        .slice(colon + 1)
        .trim();
  }
  return headers;
}

const isBuiltIn = (route: Route) =>
  route.path.startsWith("/_") ||
  route.path === "/openapi.json" ||
  route.path === "/docs";

const routeKey = (route: Route) => `${route.method} ${route.path}`;

const statusTone = (status: number) =>
  status < 300
    ? "text-better"
    : status < 500
      ? "text-gopher-ink"
      : "text-worse";

function prettyBody(response: Response): { code: string; lang: string } {
  if (response.headers["content-type"]?.includes("json")) {
    try {
      return {
        code: JSON.stringify(JSON.parse(response.body), null, 2),
        lang: "json",
      };
    } catch {
      // not JSON after all
    }
  }
  return { code: response.body.slice(0, 4000), lang: "text" };
}

export function RequestPane({
  routes,
  ready,
  send,
}: {
  readonly routes: readonly Route[];
  /** Whether the app is up. Sending waits for it. */
  readonly ready: boolean;
  readonly send: Send;
}) {
  const [method, setMethod] = React.useState("GET");
  const [path, setPath] = React.useState("/_health");
  const [body, setBody] = React.useState("");
  const [headersText, setHeadersText] = React.useState("");
  const [tab, setTab] = React.useState<"body" | "headers">("body");
  const [sending, setSending] = React.useState(false);
  const [response, setResponse] = React.useState<Response>();
  const [failure, setFailure] = React.useState<string>();
  const picked = React.useRef(false);

  const choose = (route: Route) => {
    picked.current = true;
    setMethod(route.method);
    setPath(route.path);
    setBody(
      route.body === undefined ? "" : JSON.stringify(route.body, null, 2),
    );
  };

  // Until the learner picks a route, follow the app: its first action, else its first route.
  React.useEffect(() => {
    if (picked.current || routes.length === 0) return;
    const route =
      routes.find((candidate) => !isBuiltIn(candidate)) ?? routes[0]!;
    setMethod(route.method);
    setPath(route.path);
    setBody(
      route.body === undefined ? "" : JSON.stringify(route.body, null, 2),
    );
  }, [routes]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSending(true);
    setFailure(undefined);
    try {
      const hasBody =
        method !== "GET" && method !== "DELETE" && body.trim() !== "";
      const headers = {
        ...(hasBody ? { "content-type": "application/json" } : {}),
        ...parseHeaders(headersText),
      };
      setResponse(
        await send(method, path, headers, hasBody ? body : undefined),
      );
    } catch (error) {
      setResponse(undefined);
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  const current = routes.find(
    (route) => routeKey(route) === `${method} ${path}`,
  );
  const shown = response ? prettyBody(response) : undefined;
  const tabButton = (name: "body" | "headers", label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === name}
      onClick={() => setTab(name)}
      className="px-2 py-1 text-xs text-muted-foreground aria-selected:text-foreground aria-selected:underline aria-selected:underline-offset-4"
    >
      {label}
    </button>
  );

  return (
    <div className="@container flex h-full min-h-0 flex-col">
      <form
        onSubmit={submit}
        className="flex flex-wrap items-center gap-2 border-b p-2"
      >
        <Select
          value={current ? routeKey(current) : null}
          onValueChange={(value) => {
            const route = routes.find(
              (candidate) => routeKey(candidate) === value,
            );
            if (route) choose(route);
          }}
        >
          <SelectTrigger
            aria-label="Route"
            className={`${field} w-full min-w-0 @md:w-52`}
          >
            <SelectValue placeholder="Custom request" />
          </SelectTrigger>
          <SelectContent>
            {routes.map((route) => (
              <SelectItem
                key={routeKey(route)}
                value={routeKey(route)}
                className="font-mono text-xs"
              >
                {routeKey(route)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={method}
          onValueChange={(value) => {
            if (value === null) return;
            picked.current = true;
            setMethod(value);
          }}
        >
          <SelectTrigger aria-label="Method" className={`${field} w-24`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {methods.map((name) => (
              <SelectItem key={name} value={name} className="font-mono text-xs">
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <label className="sr-only" htmlFor="request-path">
          Path
        </label>
        <input
          id="request-path"
          className={`${field} min-w-32 flex-1`}
          value={path}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            picked.current = true;
            setPath(event.target.value);
          }}
        />
        <button
          type="submit"
          disabled={!ready || sending}
          className="home-button home-button-primary !min-h-8 !px-3 text-xs disabled:opacity-50"
        >
          Send <SendIcon className="size-3" />
        </button>
      </form>
      <div className="grid min-h-0 flex-1 @2xl:grid-cols-2 @2xl:divide-x">
        <div className="flex min-h-0 flex-col border-b @2xl:border-b-0">
          <div role="tablist" className="flex gap-1 border-b px-2 py-1">
            {tabButton("body", "Body")}
            {tabButton("headers", "Headers")}
          </div>
          {tab === "body" ? (
            <textarea
              aria-label="Request body, JSON"
              className="min-h-20 flex-1 resize-none bg-transparent p-3 font-mono text-xs outline-none"
              value={body}
              spellCheck={false}
              placeholder={
                method === "GET"
                  ? "A GET request has no body"
                  : '{ "title": "..." }'
              }
              onChange={(event) => setBody(event.target.value)}
            />
          ) : (
            <textarea
              aria-label="Request headers, one name: value per line"
              className="min-h-20 flex-1 resize-none bg-transparent p-3 font-mono text-xs outline-none"
              value={headersText}
              spellCheck={false}
              placeholder="authorization: Bearer alice-token"
              onChange={(event) => setHeadersText(event.target.value)}
            />
          )}
        </div>
        <div
          className="flex min-h-0 flex-col overflow-auto"
          aria-live="polite"
          aria-label="Response"
        >
          {failure ? (
            <p className="p-3 text-xs text-worse">{failure}</p>
          ) : response && shown ? (
            <>
              <p className="flex items-baseline gap-3 border-b px-3 py-1.5 font-mono text-xs">
                <span
                  className={`font-medium ${statusTone(response.status)}`}
                  data-testid="status"
                >
                  {response.status}
                </span>
                <span className="text-muted-foreground">
                  {Math.max(1, Math.round(response.ms))} ms
                </span>
                {response.headers["x-trace-id"] && (
                  <span
                    className="truncate text-muted-foreground"
                    title="x-trace-id"
                  >
                    {response.headers["x-trace-id"]}
                  </span>
                )}
              </p>
              <div className="px-3 py-2" data-testid="response-body">
                <SourceCode code={shown.code} lang={shown.lang} />
              </div>
              <details className="border-t px-3 py-1.5 text-xs text-muted-foreground">
                <summary className="cursor-pointer">Headers</summary>
                <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 font-mono">
                  {Object.entries(response.headers).map(([name, value]) => (
                    <React.Fragment key={name}>
                      <dt>{name}</dt>
                      <dd className="min-w-0 break-all text-foreground">
                        {value}
                      </dd>
                    </React.Fragment>
                  ))}
                </dl>
              </details>
            </>
          ) : (
            <p className="p-3 text-xs text-muted-foreground">
              {ready
                ? "Send a request to see the answer."
                : "Starting your app…"}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
