import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  ApiDocumentsCodec,
  deref,
  exampleOf,
  flattenTree,
  operationDetail,
  resolvePointer,
  schemaTree,
} from "../dashboard/components/api-schema";

const document = {
  openapi: "3.0.3",
  servers: [
    {
      url: "https://{region}.example.com/v1",
      variables: { region: { default: "eu" } },
    },
  ],
  paths: {
    "/users/{id}": {
      parameters: [{ $ref: "#/components/parameters/Id" }],
      get: {
        summary: "Get a user",
        parameters: [
          {
            name: "expand",
            in: "query",
            schema: { type: "string", enum: ["posts", "teams"] },
          },
        ],
        responses: {
          default: {
            description: "Failure",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
          "200": {
            description: "The user",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/User" },
              },
            },
          },
        },
      },
      post: {
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string", example: "Ada" } },
              },
            },
          },
        },
        responses: {},
      },
    },
  },
  components: {
    parameters: {
      Id: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "integer", minimum: 1 },
      },
    },
    schemas: {
      Error: { type: "object", properties: { message: { type: "string" } } },
      Base: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", format: "uuid" } },
      },
      User: {
        allOf: [
          { $ref: "#/components/schemas/Base" },
          {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "Display name" },
              nickname: { type: ["string", "null"] },
              friends: {
                type: "array",
                items: { $ref: "#/components/schemas/User" },
              },
              role: {
                oneOf: [
                  { type: "string", enum: ["admin"] },
                  { type: "integer" },
                ],
              },
            },
          },
        ],
      },
    },
  },
};

describe("ApiDocumentsCodec", () => {
  it("keeps a document as plain JSON and refuses one with no title", () => {
    const decode = Schema.decodeUnknownSync(ApiDocumentsCodec);
    expect(decode([{ title: "API", document }])[0]?.document.openapi).toBe(
      "3.0.3",
    );
    expect(() => decode([{ document }])).toThrow();
  });
});

describe("resolvePointer and deref", () => {
  it("follows a local pointer, with escapes", () => {
    expect(resolvePointer({ a: { "b/c": 1 } }, "#/a/b~1c")).toBe(1);
    expect(resolvePointer({ a: [{ x: 2 }] }, "#/a/0/x")).toBe(2);
    expect(resolvePointer({}, "#/missing/deep")).toBeUndefined();
    expect(resolvePointer({}, "https://elsewhere/x.json#/a")).toBeUndefined();
  });

  it("follows a chain of refs and stops at a loop", () => {
    const doc = {
      a: { $ref: "#/b" },
      b: { type: "string" },
      x: { $ref: "#/y" },
      y: { $ref: "#/x" },
    };
    expect(deref(doc, { $ref: "#/a" })).toEqual({
      value: { type: "string" },
      ref: "#/b",
    });
    expect(deref(doc, { $ref: "#/x" }).value).toBeUndefined();
  });
});

describe("schemaTree", () => {
  const user = schemaTree(document, { $ref: "#/components/schemas/User" });

  it("merges allOf and marks required properties", () => {
    expect(user.type).toBe("object");
    expect(user.ref).toBe("User");
    expect(user.children.map((child) => [child.name, child.required])).toEqual([
      ["id", true],
      ["name", true],
      ["nickname", false],
      ["friends", false],
      ["role", false],
    ]);
  });

  it("reads nullable types, formats and descriptions", () => {
    const byName = Object.fromEntries(
      user.children.map((child) => [child.name, child]),
    );
    expect(byName.nickname).toMatchObject({ type: "string", nullable: true });
    expect(byName.id).toMatchObject({ type: "string", format: "uuid" });
    expect(byName.name?.description).toBe("Display name");
  });

  it("stops where a schema contains itself", () => {
    const friends = user.children.find((child) => child.name === "friends");
    expect(friends?.type).toBe("User[]");
    expect(friends?.circular).toBe(true);
    expect(friends?.children).toEqual([]);
  });

  it("lists the alternatives of a oneOf", () => {
    const role = user.children.find((child) => child.name === "role");
    expect(role).toMatchObject({ alternatives: "oneOf", type: "one of" });
    expect(role?.children.map((child) => [child.name, child.type])).toEqual([
      ["option 1", "string"],
      ["option 2", "integer"],
    ]);
  });

  it("keeps the default and deprecated flag a nullable wrapper holds", () => {
    const tree = schemaTree(document, {
      anyOf: [{ type: "string" }, { type: "null" }],
      default: "x",
      deprecated: true,
    });
    expect(tree).toMatchObject({
      type: "string",
      nullable: true,
      defaultValue: "x",
      deprecated: true,
    });
  });

  it("keeps the allowed values of an array's items", () => {
    const tree = schemaTree(document, {
      type: "array",
      items: { type: "string", enum: ["a", "b"] },
    });
    expect(tree.type).toBe("string[]");
    expect(tree.enumValues).toEqual(["a", "b"]);
  });

  it("does not choke on what is not a schema", () => {
    expect(schemaTree(document, undefined).type).toBe("any");
    expect(schemaTree(document, { $ref: "#/nowhere" }).type).toBe("any");
    expect(schemaTree(document, true).type).toBe("any");
  });

  it("flattens a root's properties without the root line", () => {
    const rows = flattenTree(user);
    expect(rows[0]).toMatchObject({ depth: 0, node: { name: "id" } });
    // The role's alternatives sit one level in.
    expect(
      rows.filter((row) => row.depth === 1).map((row) => row.node.name),
    ).toEqual(["option 1", "option 2"]);
  });
});

describe("exampleOf", () => {
  it("makes a value from the schema, keeping a given example", () => {
    expect(exampleOf(document, { $ref: "#/components/schemas/User" })).toEqual({
      id: "00000000-0000-4000-8000-000000000000",
      name: "string",
      nickname: "string",
      friends: [null],
      role: "admin",
    });
    expect(exampleOf(document, { type: "string", example: "x" })).toBe("x");
    expect(exampleOf(document, { type: "integer", minimum: 3 })).toBe(3);
    expect(exampleOf(document, { type: "string", enum: ["a", "b"] })).toBe("a");
  });
});

describe("operationDetail", () => {
  const get = operationDetail(document, {
    method: "get",
    path: "/users/{id}",
    title: "Get a user",
  });

  it("joins path-level and operation-level parameters", () => {
    expect(
      get?.parameters.map((parameter) => [
        parameter.name,
        parameter.location,
        parameter.required,
      ]),
    ).toEqual([
      ["id", "path", true],
      ["expand", "query", false],
    ]);
    expect(get?.parameters[1]?.example).toBe("posts");
  });

  it("puts default responses last and follows their refs", () => {
    expect(get?.responses.map((response) => response.status)).toEqual([
      "200",
      "default",
    ]);
    expect(get?.responses[0]?.content[0]?.schema?.ref).toBe("User");
    expect(get?.responses[0]?.content[0]?.example).toMatchObject({
      name: "string",
    });
  });

  it("reads the request body and fills server variables", () => {
    const post = operationDetail(document, {
      method: "post",
      path: "/users/{id}",
      title: "x",
    });
    expect(post?.requestBody?.required).toBe(true);
    expect(post?.requestBody?.content[0]?.example).toEqual({ name: "Ada" });
    expect(get?.servers).toEqual([
      { url: "https://eu.example.com/v1", description: undefined },
    ]);
  });

  it("walks the schemas once per operation, however often the page draws", () => {
    // Every field shares the next level's schema, so a walk grows with width ** depth.
    const schemas: Record<string, unknown> = {};
    for (let level = 0; level < 6; level++)
      schemas[`L${level}`] = {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 6 }, (_, field) => [
            `f${field}`,
            level === 5
              ? { type: "string" }
              : { $ref: `#/components/schemas/L${level + 1}` },
          ]),
        ),
      };
    const big = {
      paths: {
        "/x": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/L0" },
                },
              },
            },
          },
        },
      },
      components: { schemas },
    };
    const operation = { method: "post", path: "/x", title: "x" } as const;
    let started = performance.now();
    operationDetail(big, operation);
    const firstWalk = performance.now() - started;
    started = performance.now();
    for (let draw = 0; draw < 5; draw++) operationDetail(big, operation);
    // Compared with the first walk, not a fixed time, so a slow machine does not fail it.
    expect(performance.now() - started).toBeLessThan(firstWalk / 5);
  });

  it("returns nothing for an operation the document lacks", () => {
    expect(
      operationDetail(document, {
        method: "delete",
        path: "/users/{id}",
        title: "x",
      }),
    ).toBeUndefined();
    expect(
      operationDetail(document, { method: "get", path: "/nope", title: "x" }),
    ).toBeUndefined();
  });
});
