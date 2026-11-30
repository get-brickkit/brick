import { describe, expect, it } from "bun:test";
import {
  buildRequest,
  exampleText,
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

  it("keeps a typed semicolon inside its cookie, and a pasted value as it was", () => {
    const request = buildRequest({
      ...draft,
      values: { "cookie:session": "a; admin=1" },
    });
    expect(request.cookie).toBe("session=a%3B admin=1");
    const pasted = buildRequest({
      ...draft,
      values: { "cookie:session": "tok.sig%3D" },
    });
    expect(pasted.cookie).toBe("session=tok.sig%3D");
  });

  it("leaves an empty path parameter as written and sends no body with GET", () => {
    const request = buildRequest({ ...draft, method: "GET", values: {} });
    expect(request.url).toBe("http://localhost:3000/users/{id}/notes");
    expect(request.body).toBeUndefined();
    expect(request.headers["content-type"]).toBeUndefined();
    expect(request.cookie).toBeUndefined();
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
