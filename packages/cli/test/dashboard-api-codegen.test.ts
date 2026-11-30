import { describe, expect, it } from "bun:test";
import {
  CODE_LANGUAGES,
  codeSample,
} from "../dashboard/components/api-codegen";
import {
  buildRequest,
  type RequestDraft,
} from "../dashboard/components/api-samples";

const draft: RequestDraft = {
  method: "post",
  server: "http://localhost:3000/",
  path: "/users/{id}/notes",
  parameters: [
    { location: "path", name: "id" },
    { location: "query", name: "tag" },
    { location: "header", name: "X-Org" },
    { location: "cookie", name: "session" },
  ],
  values: {
    "path:id": "a b",
    "query:tag": "x&y",
    "header:X-Org": "acme",
    "cookie:session": "s1",
  },
  contentType: "application/json",
  body: '{"text":"it\'s"}',
};
const request = buildRequest(draft);
const bare = buildRequest({
  ...draft,
  method: "get",
  values: {},
  body: "",
});

describe("code samples", () => {
  it("offers the languages the reference has always offered, JavaScript first", () => {
    expect(CODE_LANGUAGES.map((language) => language.label)).toEqual([
      "JavaScript",
      "cURL",
      "Python",
      "Go",
      "Java",
      "C#",
      "Rust",
    ]);
  });

  it("falls back to JavaScript for a language it does not know", () => {
    expect(codeSample("cobol", request)).toBe(codeSample("js", request));
  });

  it("writes JavaScript with the JSON body as JSON.stringify", () => {
    expect(codeSample("js", request)).toBe(
      [
        'const body = JSON.stringify({\n  "text": "it\'s"\n})',
        "",
        'fetch("http://localhost:3000/users/a%20b/notes?tag=x%26y", {',
        '  method: "POST",',
        "  headers: {",
        '    "Content-Type": "application/json",',
        '    "x-org": "acme",',
        '    "cookie": "session=s1"',
        "  },",
        "  body",
        "})",
      ].join("\n"),
    );
    expect(codeSample("js", bare)).toBe(
      'fetch("http://localhost:3000/users/{id}/notes", {\n  method: "GET"\n})',
    );
  });

  it("writes a body that is not JSON as the text it is", () => {
    const text = buildRequest({ ...draft, body: "{oops" });
    expect(codeSample("js", text)).toContain("const body = `{oops`");
  });

  it("writes cURL with the quotes escaped", () => {
    expect(codeSample("curl", request)).toBe(
      [
        "curl -X POST 'http://localhost:3000/users/a%20b/notes?tag=x%26y'",
        "  -H 'Content-Type: application/json'",
        "  -H 'x-org: acme'",
        "  --cookie 'session=s1'",
        "  -d '{\n  \"text\": \"it'\\''s\"\n}'",
      ].join(" \\\n"),
    );
  });

  it("writes Python, Go, Java, C# and Rust around the same call", () => {
    for (const id of ["python", "go", "java", "csharp", "rust"]) {
      const code = codeSample(id, request);
      expect(code).toContain(
        "http://localhost:3000/users/a%20b/notes?tag=x%26y",
      );
      expect(code).toContain("acme");
      // Python passes the cookie as a dict, the rest as the header.
      expect(code).toContain(
        id === "python" ? `"session": "s1"` : "session=s1",
      );
      expect(code).toContain("application/json");
    }
    expect(codeSample("python", request)).toContain(
      'response = requests.request("POST", url, data = body, headers = {',
    );
    expect(codeSample("go", request)).toContain(
      'req, _ := http.NewRequest("POST", url, body)',
    );
    expect(codeSample("java", request)).toContain('.method("POST", body)');
    expect(codeSample("csharp", request)).toContain("HttpMethod.Post");
    expect(codeSample("rust", request)).toContain(
      ".request(Method::POST, url)",
    );
  });

  it("sends no body in any language for a request without one", () => {
    expect(codeSample("python", bare)).toContain(
      'requests.request("GET", url)',
    );
    expect(codeSample("go", bare)).toContain(
      'http.NewRequest("GET", url, nil)',
    );
    expect(codeSample("java", bare)).toContain("noBody()");
    expect(codeSample("csharp", bare)).not.toContain("Content =");
    expect(codeSample("rust", bare)).not.toContain(".body(");
  });
});

describe("code samples that a compiler would read", () => {
  it("keeps bidi control characters out of the Rust literal, as escapes", () => {
    const bidi = buildRequest({ ...draft, body: "a‮b⁦c" });
    const code = codeSample("rust", bidi);
    // rustc denies these characters inside a literal.
    expect(code).not.toMatch(/[‪-‮⁦-⁩]/);
    expect(code).toContain("a\\u{202E}b\\u{2066}c");
  });

  it("hands C# only the media type, as StringContent parses nothing else", () => {
    const withCharset = buildRequest({
      ...draft,
      contentType: "application/json; charset=utf-8",
    });
    expect(codeSample("csharp", withCharset)).toContain(
      'Encoding.UTF8, "application/json");',
    );
  });
});
