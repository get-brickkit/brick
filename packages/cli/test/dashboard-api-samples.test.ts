import { describe, expect, it } from "bun:test";
import {
  buildRequest,
  curlSample,
  exampleText,
  fetchSample,
  prettyBody,
  type RequestDraft,
} from "../dashboard/components/api-samples";

const draft: RequestDraft = {
  method: "post",
  server: "http://localhost:3000/",
  path: "/users/{id}/notes",
  parameters: [
    { location: "path", name: "id" },
    { location: "query", name: "tag" },
    { location: "query", name: "limit" },
    { location: "header", name: "X-Org" },
    { location: "cookie", name: "session" },
  ],
  values: {
    "path:id": "a b",
    "query:tag": "x&y",
    "query:limit": "",
    "header:X-Org": "acme",
    "cookie:session": "s1",
  },
  contentType: "application/json",
  body: '{"text":"it\'s"}',
};

describe("buildRequest", () => {
  it("fills the path, encodes the query and skips empty values", () => {
    const request = buildRequest(draft);
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "http://localhost:3000/users/a%20b/notes?tag=x%26y",
    );
    expect(request.headers).toEqual({
      "content-type": "application/json",
      "x-org": "acme",
    });
    expect(request.cookie).toBe("session=s1");
    expect(request.body).toBe('{"text":"it\'s"}');
  });

  it("leaves an empty path parameter as written and sends no body with GET", () => {
    const request = buildRequest({ ...draft, method: "GET", values: {} });
    expect(request.url).toBe("http://localhost:3000/users/{id}/notes");
    expect(request.body).toBeUndefined();
    expect(request.headers["content-type"]).toBeUndefined();
    expect(request.cookie).toBeUndefined();
  });
});

describe("samples", () => {
  const request = buildRequest(draft);

  it("writes curl with the quotes escaped", () => {
    expect(curlSample(request)).toBe(
      [
        "curl -X POST 'http://localhost:3000/users/a%20b/notes?tag=x%26y'",
        "  -H 'content-type: application/json'",
        "  -H 'x-org: acme'",
        "  -b 'session=s1'",
        "  -d '{\"text\":\"it'\\''s\"}'",
      ].join(" \\\n"),
    );
    expect(
      curlSample(
        buildRequest({ ...draft, method: "get", values: {}, body: "" }),
      ),
    ).toBe("curl 'http://localhost:3000/users/{id}/notes'");
  });

  it("writes fetch with a JSON body as JSON.stringify", () => {
    const code = fetchSample(request);
    expect(code).toContain(
      'fetch("http://localhost:3000/users/a%20b/notes?tag=x%26y", {',
    );
    expect(code).toContain('method: "POST"');
    expect(code).toContain('"content-type": "application/json"');
    expect(code).toContain(
      'body: JSON.stringify({\n    "text": "it\'s"\n  }),',
    );
    expect(code.endsWith("const data = await response.json();")).toBe(true);
    expect(
      fetchSample(
        buildRequest({ ...draft, method: "get", values: {}, body: "" }),
      ),
    ).toBe(
      'const response = await fetch("http://localhost:3000/users/{id}/notes");\nconst data = await response.json();',
    );
  });

  it("sends a body that is not JSON as the text it is", () => {
    const code = fetchSample(buildRequest({ ...draft, body: "{oops" }));
    expect(code).toContain('body: "{oops",');
  });
});

describe("exampleText and prettyBody", () => {
  it("writes an example as the content type wants it", () => {
    expect(exampleText("application/json", { a: 1 })).toBe('{\n  "a": 1\n}');
    expect(
      exampleText("application/x-www-form-urlencoded", { a: "1 2", b: [3] }),
    ).toBe("a=1+2&b=%5B3%5D");
    expect(exampleText("text/plain", "hello")).toBe("hello");
    expect(exampleText("application/json", null)).toBe("");
  });

  it("indents JSON bodies and leaves the rest", () => {
    expect(prettyBody('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyBody("not json")).toBe("not json");
  });
});
