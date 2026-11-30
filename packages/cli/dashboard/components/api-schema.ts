/*
 * What the APIs view reads of an OpenAPI document, as pure functions. The
 * documents are plain JSON the app serves, so only their envelope is a Schema
 * (`ApiDocumentCodec`); the rest is read defensively, since a document may
 * leave out or get wrong any part of the spec. `$ref`s are followed inside
 * the document (`#/…`), never fetched.
 */
import { Schema } from "effect";
import type { ApiMethod, ApiOperation } from "../api-operations";

/** `/api/openapi`: the app's documents, each with a name and the document as plain JSON. */
export const ApiDocumentCodec = Schema.Struct({
  title: Schema.String,
  document: Schema.Record(Schema.String, Schema.Unknown),
});
export const ApiDocumentsCodec = Schema.Array(ApiDocumentCodec);

export type Obj = Readonly<Record<string, unknown>>;

const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Deep enough for any real schema; a deeper one is cut off and shown as `…`. */
const MAX_DEPTH = 8;

// ---------------------------------------------------------------------------
// $ref
// ---------------------------------------------------------------------------

/** `#/components/schemas/User` as the object it points at; undefined when it points at nothing or outside the document. */
export function resolvePointer(document: Obj, ref: string): unknown {
  if (!ref.startsWith("#")) return undefined;
  let current: unknown = document;
  for (const raw of ref.slice(1).split("/").slice(1)) {
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      // Kept as written.
    }
    segment = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObj(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** The name a `$ref` ends in: `#/components/schemas/User` is `User`. */
export const refName = (ref: string): string => {
  const last = ref.split("/").at(-1) ?? ref;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
};

/**
 * Follows `$ref`s until a value that is not one. `ref` is the last one
 * followed; `value` is undefined when the chain dead-ends or loops.
 */
export function deref(
  document: Obj,
  value: unknown,
): { value: unknown; ref: string | undefined } {
  const seen = new Set<string>();
  let ref: string | undefined;
  let current = value;
  while (isObj(current) && typeof current.$ref === "string") {
    if (seen.has(current.$ref)) return { value: undefined, ref };
    seen.add(current.$ref);
    ref = current.$ref;
    current = resolvePointer(document, ref);
  }
  return { value: current, ref };
}

// ---------------------------------------------------------------------------
// Schemas as a tree
// ---------------------------------------------------------------------------

/** One schema as the page shows it: a line, with its properties or alternatives beneath. */
export interface SchemaNode {
  /** The property name; undefined for a root, `[key]` for additionalProperties. */
  name: string | undefined;
  /** `string`, `integer`, `User[]`, `object`, `oneOf`, `any`. */
  type: string;
  required: boolean;
  nullable: boolean;
  deprecated: boolean;
  description: string | undefined;
  format: string | undefined;
  /** `min 1`, `max length 20`, `pattern ^a`. */
  constraints: string[];
  enumValues: unknown[] | undefined;
  defaultValue: unknown;
  example: unknown;
  /** The named schema this came from (`User`). */
  ref: string | undefined;
  /** A schema that contains itself: shown by name, not expanded again. */
  circular: boolean;
  /** Set when the children are alternatives rather than properties. */
  alternatives: "oneOf" | "anyOf" | undefined;
  children: SchemaNode[];
}

const node = (
  name: string | undefined,
  required: boolean,
  ref: string | undefined,
  rest: Partial<SchemaNode> = {},
): SchemaNode => ({
  name,
  type: "any",
  required,
  nullable: false,
  deprecated: false,
  description: undefined,
  format: undefined,
  constraints: [],
  enumValues: undefined,
  defaultValue: undefined,
  example: undefined,
  ref: ref === undefined ? undefined : refName(ref),
  circular: false,
  alternatives: undefined,
  children: [],
  ...rest,
});

/** The members of an `allOf` folded into one schema: properties and required names add up, the schema's own keys win. */
function flatten(document: Obj, schema: Obj, seen: ReadonlySet<string>): Obj {
  const parts = list(schema.allOf);
  if (parts.length === 0) return schema;
  const { allOf: _allOf, ...own } = schema;
  let merged: Record<string, unknown> = own;
  for (const part of parts) {
    const { value, ref } = deref(document, part);
    if (!isObj(value) || (ref !== undefined && seen.has(ref))) continue;
    const flat = flatten(
      document,
      value,
      ref === undefined ? seen : new Set([...seen, ref]),
    );
    // Earlier members first, as the document lists them; the schema's own wins a clash.
    const properties = {
      ...(isObj(merged.properties) ? merged.properties : {}),
      ...(isObj(flat.properties) ? flat.properties : {}),
      ...(isObj(own.properties) ? own.properties : {}),
    };
    const required = [...list(flat.required), ...list(merged.required)];
    merged = {
      ...flat,
      ...merged,
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
      ...(required.length > 0 ? { required } : {}),
    };
  }
  return merged;
}

const CONSTRAINTS: ReadonlyArray<readonly [string, string]> = [
  ["minimum", "min"],
  ["maximum", "max"],
  ["exclusiveMinimum", "above"],
  ["exclusiveMaximum", "below"],
  ["multipleOf", "multiple of"],
  ["minLength", "min length"],
  ["maxLength", "max length"],
  ["pattern", "pattern"],
  ["minItems", "min items"],
  ["maxItems", "max items"],
];

const constraintsOf = (schema: Obj): string[] =>
  CONSTRAINTS.flatMap(([key, label]) => {
    const value = schema[key];
    return typeof value === "number" || typeof value === "string"
      ? [`${label} ${value}`]
      : [];
  });

const examplesOf = (schema: Obj): unknown =>
  schema.example !== undefined
    ? schema.example
    : Array.isArray(schema.examples)
      ? schema.examples[0]
      : undefined;

/**
 * A schema as a tree to read: properties, array items and alternatives become
 * children, `$ref`s are followed, `allOf` is merged. A schema that contains
 * itself stops at the second visit (`circular`).
 */
export function schemaTree(
  document: Obj,
  schema: unknown,
  options: { name?: string | undefined; required?: boolean } = {},
  seen: ReadonlySet<string> = new Set(),
  depth = 0,
): SchemaNode {
  const { value, ref } = deref(document, schema);
  const required = options.required ?? false;
  const base = node(options.name, required, ref);
  if (!isObj(value)) return base;
  if (ref !== undefined && seen.has(ref))
    return { ...base, type: base.ref ?? "object", circular: true };
  if (depth > MAX_DEPTH) return { ...base, type: "…" };
  const below = ref === undefined ? seen : new Set([...seen, ref]);
  const s = flatten(document, value, below);

  const types = (Array.isArray(s.type) ? s.type : [s.type]).filter(
    (type): type is string => typeof type === "string",
  );
  let nullable = s.nullable === true || types.includes("null");
  const kinds = types.filter((type) => type !== "null");
  const enumValues = Array.isArray(s.enum)
    ? s.enum
    : s.const !== undefined
      ? [s.const]
      : undefined;
  const common: Partial<SchemaNode> = {
    deprecated: s.deprecated === true,
    description: text(s.description),
    format: text(s.format),
    constraints: constraintsOf(s),
    enumValues,
    defaultValue: s.default,
    example: examplesOf(s),
  };
  const child = (
    schema: unknown,
    name: string | undefined,
    required = false,
  ): SchemaNode =>
    schemaTree(document, schema, { name, required }, below, depth + 1);

  const alternatives = Array.isArray(s.oneOf)
    ? ("oneOf" as const)
    : Array.isArray(s.anyOf)
      ? ("anyOf" as const)
      : undefined;
  if (alternatives !== undefined) {
    const variants = list(s[alternatives]).filter((variant) => {
      const isNull = isObj(variant) && variant.type === "null";
      nullable ||= isNull;
      return !isNull;
    });
    if (variants.length === 1) {
      const only = child(variants[0], options.name, required);
      return {
        ...only,
        nullable: nullable || only.nullable,
        description: common.description ?? only.description,
        deprecated: common.deprecated || only.deprecated,
        defaultValue: common.defaultValue ?? only.defaultValue,
        example: common.example ?? only.example,
      };
    }
    return {
      ...base,
      ...common,
      type: alternatives === "oneOf" ? "one of" : "any of",
      nullable,
      alternatives,
      children: variants.map((variant, index) => {
        const built = child(variant, undefined);
        const title = isObj(variant) ? text(variant.title) : undefined;
        return { ...built, name: title ?? built.ref ?? `option ${index + 1}` };
      }),
    };
  }

  const requiredNames = new Set(
    list(s.required).filter((n) => typeof n === "string"),
  );
  const isArray =
    kinds.includes("array") || (kinds.length === 0 && s.items !== undefined);
  if (isArray) {
    const items = child(s.items, undefined);
    return {
      ...base,
      ...common,
      type: items.alternatives ? "array" : `${items.type}[]`,
      nullable,
      description: common.description ?? items.description,
      enumValues: common.enumValues ?? items.enumValues,
      ref: base.ref ?? items.ref,
      alternatives: items.alternatives,
      children: items.children,
      circular: items.circular,
    };
  }

  const properties = isObj(s.properties) ? s.properties : undefined;
  const additional = isObj(s.additionalProperties)
    ? s.additionalProperties
    : undefined;
  if (kinds.includes("object") || properties || additional) {
    return {
      ...base,
      ...common,
      type: "object",
      nullable,
      children: [
        ...Object.entries(properties ?? {}).map(([name, property]) =>
          child(property, name, requiredNames.has(name)),
        ),
        ...(additional ? [child(additional, "[key]")] : []),
      ],
    };
  }

  return {
    ...base,
    ...common,
    type: kinds.join(" | ") || (enumValues ? "enum" : "any"),
    nullable,
  };
}

/** The rows of a tree, parents before children, each with how deep it sits. */
export function flattenTree(
  root: SchemaNode,
): ReadonlyArray<{ node: SchemaNode; depth: number }> {
  const rows: Array<{ node: SchemaNode; depth: number }> = [];
  const visit = (current: SchemaNode, depth: number) => {
    rows.push({ node: current, depth });
    for (const next of current.children) visit(next, depth + 1);
  };
  // A root with properties is shown by them; the root line itself adds nothing.
  if (root.name === undefined && root.children.length > 0)
    for (const next of root.children) visit(next, 0);
  else visit(root, 0);
  return rows;
}

// ---------------------------------------------------------------------------
// Examples
// ---------------------------------------------------------------------------

const STRING_EXAMPLES: Record<string, string> = {
  "date-time": "2024-01-01T00:00:00Z",
  date: "2024-01-01",
  time: "00:00:00",
  email: "user@example.com",
  uuid: "00000000-0000-4000-8000-000000000000",
  uri: "https://example.com",
  url: "https://example.com",
  hostname: "example.com",
  ipv4: "127.0.0.1",
};

/** A value that satisfies the schema: its own example or default when it has one, else one made from its types. */
export function exampleOf(
  document: Obj,
  schema: unknown,
  seen: ReadonlySet<string> = new Set(),
  depth = 0,
): unknown {
  const { value, ref } = deref(document, schema);
  if (!isObj(value) || depth > MAX_DEPTH) return null;
  if (ref !== undefined && seen.has(ref)) return null;
  const below = ref === undefined ? seen : new Set([...seen, ref]);
  const s = flatten(document, value, below);
  const given = examplesOf(s);
  if (given !== undefined) return given;
  if (s.default !== undefined) return s.default;
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  const alternatives = list(s.oneOf ?? s.anyOf).filter(
    (variant) => !(isObj(variant) && variant.type === "null"),
  );
  if (alternatives.length > 0)
    return exampleOf(document, alternatives[0], below, depth + 1);

  const type = (Array.isArray(s.type) ? s.type : [s.type]).find(
    (kind) => typeof kind === "string" && kind !== "null",
  );
  const inner = (next: unknown) => exampleOf(document, next, below, depth + 1);
  if (type === "array" || (type === undefined && s.items !== undefined))
    return s.items === undefined ? [] : [inner(s.items)];
  if (type === "object" || (type === undefined && isObj(s.properties)))
    return Object.fromEntries(
      Object.entries(isObj(s.properties) ? s.properties : {}).map(
        ([name, property]) => [name, inner(property)],
      ),
    );
  if (type === "integer" || type === "number")
    return typeof s.minimum === "number" ? s.minimum : 0;
  if (type === "boolean") return true;
  if (type === "string")
    return STRING_EXAMPLES[text(s.format) ?? ""] ?? "string";
  return null;
}

// ---------------------------------------------------------------------------
// One operation
// ---------------------------------------------------------------------------

export type ParamLocation = "path" | "query" | "header" | "cookie";
const LOCATIONS: readonly string[] = ["path", "query", "header", "cookie"];

export interface ParamInfo {
  name: string;
  location: ParamLocation;
  required: boolean;
  deprecated: boolean;
  description: string | undefined;
  schema: SchemaNode;
  /** What Try it starts the field with: the parameter's example, else its schema's, else empty. */
  example: string;
}

export interface MediaInfo {
  contentType: string;
  schema: SchemaNode | undefined;
  /** The document's own example, else one made from the schema. */
  example: unknown;
}

export interface ResponseInfo {
  /** `200`, `4XX`, `default`. */
  status: string;
  description: string | undefined;
  content: MediaInfo[];
}

export interface ServerInfo {
  url: string;
  description: string | undefined;
}

export interface OperationDetail {
  method: ApiMethod;
  path: string;
  title: string;
  summary: string | undefined;
  description: string | undefined;
  operationId: string | undefined;
  deprecated: boolean;
  tags: string[];
  parameters: ParamInfo[];
  requestBody:
    | {
        required: boolean;
        description: string | undefined;
        content: MediaInfo[];
      }
    | undefined;
  responses: ResponseInfo[];
  servers: ServerInfo[];
}

/** The props schema for a prop that holds an `OperationDetail`: it is made in-process, so it is only recognized. */
export const OperationDetailSchema: Schema.Codec<OperationDetail> =
  Schema.declare(
    (value: unknown): value is OperationDetail =>
      typeof value === "object" &&
      value !== null &&
      "parameters" in value &&
      "responses" in value,
  );

const scalar = (value: unknown): string =>
  value === undefined || value === null
    ? ""
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

function mediaOf(document: Obj, content: unknown): MediaInfo[] {
  if (!isObj(content)) return [];
  return Object.entries(content).map(([contentType, raw]) => {
    const media = deref(document, raw).value;
    const m = isObj(media) ? media : {};
    let example = m.example;
    if (example === undefined && isObj(m.examples)) {
      const first = deref(document, Object.values(m.examples)[0]).value;
      if (isObj(first)) example = first.value;
    }
    return {
      contentType,
      schema:
        m.schema === undefined ? undefined : schemaTree(document, m.schema),
      example:
        example !== undefined
          ? example
          : m.schema === undefined
            ? undefined
            : exampleOf(document, m.schema),
    };
  });
}

function serversOf(...sources: unknown[]): ServerInfo[] {
  const source = sources.find((candidate) => list(candidate).length > 0);
  return list(source).flatMap((server) => {
    if (!isObj(server) || typeof server.url !== "string") return [];
    const variables = isObj(server.variables) ? server.variables : {};
    const url = server.url.replace(/\{([^}]+)\}/g, (whole, name: string) => {
      const variable = variables[name];
      return isObj(variable) && typeof variable.default === "string"
        ? variable.default
        : whole;
    });
    return [{ url, description: text(server.description) }];
  });
}

const details = new WeakMap<Obj, Map<string, OperationDetail | undefined>>();

/**
 * The operation as the page shows it, with every `$ref` it uses followed. Kept
 * per document: the page asks on every draw, and a shared schema is walked
 * once per use.
 */
export function operationDetail(
  document: Obj,
  operation: Pick<ApiOperation, "method" | "path" | "title">,
): OperationDetail | undefined {
  let kept = details.get(document);
  if (!kept) details.set(document, (kept = new Map()));
  const key = JSON.stringify([
    operation.method,
    operation.path,
    operation.title,
  ]);
  if (!kept.has(key)) kept.set(key, buildDetail(document, operation));
  return kept.get(key);
}

function buildDetail(
  document: Obj,
  operation: Pick<ApiOperation, "method" | "path" | "title">,
): OperationDetail | undefined {
  const paths = isObj(document.paths) ? document.paths : {};
  const item = paths[operation.path];
  if (!isObj(item)) return undefined;
  const found = item[operation.method];
  if (!isObj(found)) return undefined;

  const parameters = new Map<string, ParamInfo>();
  for (const raw of [...list(item.parameters), ...list(found.parameters)]) {
    const parameter = deref(document, raw).value;
    if (!isObj(parameter) || typeof parameter.name !== "string") continue;
    const location = parameter.in;
    if (typeof location !== "string" || !LOCATIONS.includes(location)) continue;
    const schema =
      parameter.schema ??
      (isObj(parameter.content)
        ? Object.values(parameter.content).map((media) =>
            isObj(media) ? media.schema : undefined,
          )[0]
        : undefined);
    const tree = schemaTree(document, schema, {
      name: parameter.name,
      required: parameter.required === true || location === "path",
    });
    parameters.set(`${location}:${parameter.name}`, {
      name: parameter.name,
      location: location as ParamLocation,
      required: parameter.required === true || location === "path",
      deprecated: parameter.deprecated === true,
      description: text(parameter.description) ?? tree.description,
      schema: tree,
      example: scalar(
        parameter.example ??
          tree.example ??
          tree.defaultValue ??
          tree.enumValues?.[0],
      ),
    });
  }

  const body = deref(document, found.requestBody).value;
  const responses = isObj(found.responses) ? found.responses : {};
  return {
    method: operation.method,
    path: operation.path,
    title: operation.title,
    summary: text(found.summary) ?? text(item.summary),
    description: text(found.description) ?? text(item.description),
    operationId: text(found.operationId),
    deprecated: found.deprecated === true,
    tags: list(found.tags).filter(
      (tag): tag is string => typeof tag === "string",
    ),
    parameters: [...parameters.values()],
    requestBody: isObj(body)
      ? {
          required: body.required === true,
          description: text(body.description),
          content: mediaOf(document, body.content),
        }
      : undefined,
    responses: Object.entries(responses)
      .sort(([a], [b]) => Number(a === "default") - Number(b === "default"))
      .map(([status, raw]) => {
        const response = deref(document, raw).value;
        const r = isObj(response) ? response : {};
        return {
          status,
          description: text(r.description),
          content: mediaOf(document, r.content),
        };
      }),
    servers: serversOf(found.servers, item.servers, document.servers),
  };
}
