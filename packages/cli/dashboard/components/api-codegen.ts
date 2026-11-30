/*
 * The request samples beside Try it, in the languages the reference has always
 * offered (JavaScript, cURL, Python, Go, Java, C#, Rust). Each is a function of
 * the `BuiltRequest` the Send button makes, so a sample is always that call.
 * Their output follows Fumadocs OpenAPI's generators, which the reference used
 * before; the body is the text typed, with JSON indented.
 */
import type { BuiltRequest } from "./api-samples";

export interface CodeLanguage {
  readonly id: string;
  readonly label: string;
  /** The Shiki-style language name, for a highlighter. */
  readonly lang: string;
  readonly generate: (request: BuiltRequest) => string;
}

const doubleQuote = (value: string): string =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'\\''`)}'`;
const indent = (code: string, tab = 1): string =>
  code
    .split("\n")
    .map((line) => (line.length === 0 ? line : "  ".repeat(tab) + line))
    .join("\n");

const backslash = (c: string): string =>
  c === "\r" ? "\\r" : c === "\0" ? "\\000" : `\\${c}`;
const escapeTripleQuotes = (value: string): string =>
  value.replace(/[\\\r\0]|"(?=""|$)/g, backslash);
const pythonString = (value: string): string =>
  `"""${escapeTripleQuotes(value)}"""`;
const javaTextBlock = (value: string): string =>
  `"""\n${escapeTripleQuotes(value)}"""`;
const jsTemplateLiteral = (value: string): string =>
  `\`${value.replace(/[\\`\r]|\$\{/g, backslash)}\``;
const goString = (value: string): string =>
  `\`${value.replace(/[`\r\0]/g, (c) => `\` + ${c === "`" ? '"`"' : c === "\r" ? '"\\r"' : '"\\x00"'} + \``)}\``;
function rustString(value: string): string {
  // rustc denies bidi control characters in a literal, so they go in as escapes.
  if (/[\r\u202A-\u202E\u2066-\u2069]/.test(value))
    return `"${value.replace(/[\\"\r\t\u202A-\u202E\u2066-\u2069]/g, (c) => ({ "\\": "\\\\", '"': '\\"', "\r": "\\r", "\t": "\\t" })[c] ?? `\\u{${c.charCodeAt(0).toString(16).toUpperCase()}}`)}"`;
  let hashes = "#";
  while (value.includes(`"${hashes}`)) hashes += "#";
  return `r${hashes}"${value}"${hashes}`;
}
function csharpRawString(value: string): string {
  let quotes = '"""';
  while (value.includes(quotes)) quotes += '"';
  return `${quotes}\n${value}\n${quotes}`;
}

const contentTypeOf = (request: BuiltRequest): string | undefined =>
  request.body === undefined ? undefined : request.headers["content-type"];

/** The body as the samples write it: a JSON body indented, anything else as typed. */
function bodyText(request: BuiltRequest): string | undefined {
  if (request.body === undefined) return undefined;
  if (contentTypeOf(request)?.includes("json"))
    try {
      return JSON.stringify(JSON.parse(request.body), null, 2);
    } catch {
      // Not JSON as typed: sent as the text it is.
    }
  return request.body;
}

/** The headers other than the body's content type, with the cookie where a language wants it as one. */
const otherHeaders = (request: BuiltRequest): Array<[string, string]> =>
  Object.entries(request.headers).filter(([name]) => name !== "content-type");

const cookieOf = (request: BuiltRequest): string | undefined => request.cookie;

const javascript = (request: BuiltRequest): string => {
  const text = bodyText(request);
  const type = contentTypeOf(request);
  const parts: string[] = [];
  if (text !== undefined)
    parts.push(
      type?.includes("json") && isJson(request.body)
        ? `const body = JSON.stringify(${text})`
        : `const body = ${jsTemplateLiteral(text)}`,
    );
  const headers: Record<string, string> = {
    ...(type === undefined ? {} : { "Content-Type": type }),
    ...Object.fromEntries(otherHeaders(request)),
    ...(cookieOf(request) === undefined ? {} : { cookie: cookieOf(request)! }),
  };
  const options = [`method: "${request.method}"`];
  if (Object.keys(headers).length > 0)
    options.push(`headers: ${JSON.stringify(headers, null, 2)}`);
  if (text !== undefined) options.push("body");
  parts.push(
    `fetch(${doubleQuote(request.url)}, {\n${indent(options.join(",\n"))}\n})`,
  );
  return parts.join("\n\n");
};

const isJson = (text: string | undefined): boolean => {
  if (text === undefined) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

const curl = (request: BuiltRequest): string => {
  const parts = [`curl -X ${request.method} ${shellQuote(request.url)}`];
  const type = contentTypeOf(request);
  if (type !== undefined)
    parts.push(`-H ${shellQuote(`Content-Type: ${type}`)}`);
  for (const [name, value] of otherHeaders(request))
    parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  if (request.cookie !== undefined)
    parts.push(`--cookie ${shellQuote(request.cookie)}`);
  const text = bodyText(request);
  if (text !== undefined) parts.push(`-d ${shellQuote(text)}`);
  return parts.join(" \\\n  ");
};

const pythonObject = (entries: ReadonlyArray<[string, string]>): string =>
  `{\n${entries.map(([key, value]) => `  ${doubleQuote(key)}: ${doubleQuote(value)}`).join(", \n")}\n}`;

const python = (request: BuiltRequest): string => {
  const text = bodyText(request);
  const type = contentTypeOf(request);
  const params = [`"${request.method}"`, "url"];
  const headers: Array<[string, string]> = [
    ...(type === undefined ? [] : [["Content-Type", type] as [string, string]]),
    ...otherHeaders(request),
  ];
  if (text !== undefined) params.push("data = body");
  if (headers.length > 0) params.push(`headers = ${pythonObject(headers)}`);
  if (request.cookie !== undefined)
    params.push(
      `cookies = ${pythonObject(request.cookie.split("; ").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as [string, string]))}`,
    );
  return `import requests

url = ${doubleQuote(request.url)}
${text === undefined ? "" : `body = ${pythonString(text)}\n`}
response = requests.request(${params.join(", ")})

print(response.text)`;
};

const go = (request: BuiltRequest): string => {
  const text = bodyText(request);
  const type = contentTypeOf(request);
  const imports = [
    "fmt",
    "io",
    "net/http",
    ...(text === undefined ? [] : ["strings"]),
  ];
  const lines = [
    `req, _ := http.NewRequest("${request.method}", url, ${text === undefined ? "nil" : "body"})`,
    ...otherHeaders(request).map(
      ([name, value]) =>
        `req.Header.Add(${doubleQuote(name)}, ${doubleQuote(value)})`,
    ),
    ...(request.cookie === undefined
      ? []
      : [`req.Header.Add("Cookie", ${doubleQuote(request.cookie)})`]),
    ...(text === undefined || type === undefined
      ? []
      : [`req.Header.Add("Content-Type", ${doubleQuote(type)})`]),
    "res, _ := http.DefaultClient.Do(req)",
    "defer res.Body.Close()",
    "resBody, _ := io.ReadAll(res.Body)",
    "",
    "fmt.Println(res)",
    "fmt.Println(string(resBody))",
  ];
  return `package main

import (
${indent(imports.map((name) => `"${name}"`).join("\n"))}
)

func main() {
  url := ${doubleQuote(request.url)}
${text === undefined ? "" : `  body := strings.NewReader(${goString(text)})\n`}${indent(lines.join("\n"))}
}`;
};

const java = (request: BuiltRequest): string => {
  const text = bodyText(request);
  const type = contentTypeOf(request);
  const imports = [
    "java.net.URI",
    "java.net.http.HttpClient",
    "java.net.http.HttpRequest",
    "java.net.http.HttpResponse",
    ...(text === undefined ? [] : ["java.net.http.HttpRequest.BodyPublishers"]),
  ];
  const builder = [
    `.uri(URI.create(${doubleQuote(request.url)}))`,
    ...otherHeaders(request).map(
      ([name, value]) => `.header(${doubleQuote(name)}, ${doubleQuote(value)})`,
    ),
    ...(text === undefined || type === undefined
      ? []
      : [`.header("Content-Type", ${doubleQuote(type)})`]),
    ...(request.cookie === undefined
      ? []
      : [`.header("Cookie", ${doubleQuote(request.cookie)})`]),
    `.method("${request.method}", ${text === undefined ? "HttpRequest.BodyPublishers.noBody()" : "body"})`,
    ".build();",
  ];
  return [
    ...imports.map((name) => `import ${name};`),
    "",
    ...(text === undefined
      ? []
      : [`var body = BodyPublishers.ofString(${javaTextBlock(text)});`]),
    "HttpClient client = HttpClient.newHttpClient();",
    "HttpRequest request = HttpRequest.newBuilder()",
    indent(builder.join("\n")),
    "",
    `try {
  HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
  System.out.println("Status code: " + response.statusCode());
  System.out.println("Response body: " + response.body());
} catch (Exception e) {
  e.printStackTrace();
}`,
  ].join("\n");
};

const csharp = (request: BuiltRequest): string => {
  const text = bodyText(request);
  const type = contentTypeOf(request);
  const method = request.method[0]! + request.method.slice(1).toLowerCase();
  return [
    "using System;",
    "using System.Net.Http;",
    "using System.Text;",
    "",
    ...(text === undefined
      ? []
      : [
          `var body = new StringContent(${csharpRawString(text)}, Encoding.UTF8, ${doubleQuote((type ?? "text/plain").split(";")[0]!.trim())});`,
          "",
        ]),
    "var client = new HttpClient();",
    ...otherHeaders(request).map(
      ([name, value]) =>
        `client.DefaultRequestHeaders.Add(${doubleQuote(name)}, ${doubleQuote(value)});`,
    ),
    ...(request.cookie === undefined
      ? []
      : [
          `client.DefaultRequestHeaders.Add("cookie", ${doubleQuote(request.cookie)});`,
        ]),
    `var request = new HttpRequestMessage(HttpMethod.${method}, ${doubleQuote(request.url)})${text === undefined ? "" : " { Content = body }"};`,
    "var response = await client.SendAsync(request);",
    "var responseBody = await response.Content.ReadAsStringAsync();",
  ].join("\n");
};

const rust = (request: BuiltRequest): string => {
  const text = bodyText(request);
  const type = contentTypeOf(request);
  const lines = [
    `.request(Method::${request.method}, url)`,
    ...otherHeaders(request).map(
      ([name, value]) => `.header(${doubleQuote(name)}, ${doubleQuote(value)})`,
    ),
    ...(request.cookie === undefined
      ? []
      : [`.header("Cookie", ${doubleQuote(request.cookie)})`]),
    ...(text === undefined
      ? []
      : [
          ...(type === undefined
            ? []
            : [`.header("Content-Type", ${doubleQuote(type)})`]),
          ".body(body)",
        ]),
    ".send()",
    ".await?",
    ".text()",
    ".await?;",
  ];
  return `use reqwest::{Client, Method, Result};

#[tokio::main]
async fn main() -> Result<()> {
  let client = Client::new();

  let url = ${doubleQuote(request.url)};
${text === undefined ? "" : `  let body = ${rustString(text)};\n`}
  let res = client
${indent(lines.join("\n"), 2)}

  println!("{}", res);
  Ok(())
}`;
};

/** In the order the reference lists them: JavaScript first, as the app's own client makes calls. */
export const CODE_LANGUAGES: ReadonlyArray<CodeLanguage> = [
  { id: "js", label: "JavaScript", lang: "js", generate: javascript },
  { id: "curl", label: "cURL", lang: "bash", generate: curl },
  { id: "python", label: "Python", lang: "python", generate: python },
  { id: "go", label: "Go", lang: "go", generate: go },
  { id: "java", label: "Java", lang: "java", generate: java },
  { id: "csharp", label: "C#", lang: "csharp", generate: csharp },
  { id: "rust", label: "Rust", lang: "rust", generate: rust },
];

/** The sample in a language; an unknown id falls back to the first. */
export const codeSample = (id: string, request: BuiltRequest): string =>
  (
    CODE_LANGUAGES.find((language) => language.id === id) ?? CODE_LANGUAGES[0]!
  ).generate(request);
