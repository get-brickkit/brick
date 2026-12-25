import { expect } from "bun:test";

/** A client of a dashboard's `/mcp`, which each test starts at its own `base`. */
export const rpc = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

export const post = (
  base: string,
  body: string,
  headers: Record<string, string> = {},
) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });

export async function names(
  base: string,
  headers: Record<string, string> = {},
): Promise<string[]> {
  const { result } = await (
    await post(base, rpc("tools/list"), headers)
  ).json();
  return result.tools.map((tool: { name: string }) => tool.name);
}

/** Calls a tool: `data` is what it answered, `text` alone when it says it failed, `rpcError` when the call was refused. */
export async function call(
  base: string,
  name: string,
  args: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const response = await post(
    base,
    rpc("tools/call", { name, arguments: args }),
    headers,
  );
  expect(response.status).toBe(200);
  const { result, error } = await response.json();
  if (error) return { rpcError: error, text: "", data: undefined };
  const text: string = result.content[0].text;
  const isError = Boolean(result.isError);
  return { isError, text, data: isError ? undefined : JSON.parse(text) };
}
