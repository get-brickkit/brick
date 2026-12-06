// Part of the recording script: deleted with it when classic core is.
import type { Captured } from "../../classic";

const IDS = ["x-trace-id", "x-request-id"];

/**
 * A response as a fixture holds it: status, headers (sorted, with no `date`) and body text. The trace and request ids classic made up are renamed `tr_0`, `req_0`, ... throughout, the same name for the same id, so a recording is the same bytes each time and still has an id where the response had one.
 */
export async function captureResponse(
  response: Response,
  request?: Request,
): Promise<Captured> {
  let body = await response.text();
  const headers = [...response.headers].filter(([name]) => name !== "date");
  const names = new Map<string, string>();
  for (const [name, value] of headers)
    if (IDS.includes(name) && value !== request?.headers.get(name)) {
      const prefix = /^[a-z]+(?=_)/.exec(value)?.[0] ?? name.slice(2, 5);
      if (!names.has(value)) names.set(value, `${prefix}_${names.size}`);
    }
  const rename = (text: string) => {
    for (const [from, to] of names) text = text.replaceAll(from, to);
    return text;
  };
  body = rename(body);
  return {
    status: response.status,
    headers: headers
      .map(([name, value]): [string, string] => [name, rename(value)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    body,
  };
}
