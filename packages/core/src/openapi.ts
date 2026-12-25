import type { Schema } from "effect";
import { classCode, classDescription, classStatus } from "./errors";
import { toJsonSchemaDocument } from "./json-schema";
import { fileFields } from "./file-schema";
import {
  actionOwners,
  describeRoutes,
  pathParamNames,
  toOpenApiPath,
} from "./routes";
import { retryAfterHeader, type RateLimit } from "./rate-limit";
import type { AnyService } from "./service";

/** The OpenAPI document's defaults, shared by `Brick.App()` and `generateOpenApiSpec`. */
export const OPENAPI_DEFAULTS = Object.freeze({
  title: "Brick API",
  version: "1.0.0",
  path: "/openapi.json",
});

/** What `generateOpenApiSpec` describes, and how the document names it. */
export interface OpenApiOptions {
  title?: string;
  version?: string;
  description?: string;
  prefix?: string;
  services: readonly AnyService[];
}

type Json = Record<string, any>;

/**
 * What `strict` refuses, as JSON Schema: `true` closes the root object, `"deep"` every inline one too.
 * shortcut: `"deep"` leaves a `$ref` inside the body open, since the named schema may also describe an output; inline it when a user needs it closed.
 */
const closeObjects = (node: any, strict: boolean | "deep"): any =>
  !strict || !node || typeof node !== "object"
    ? node
    : Array.isArray(node)
      ? node.map((item) => closeObjects(item, strict))
      : Object.fromEntries(
          Object.entries(node).map(([key, value]) => [
            key,
            key === "additionalProperties" && value === true
              ? false
              : strict === "deep"
                ? closeObjects(value, strict)
                : value,
          ]),
        );

/**
 * Build the OpenAPI 3.1 document for the services: one path per action route,
 * with request and response schemas from the actions' Schemas, their declared
 * errors, tags by service, and a bearer security scheme where an action
 * authorizes. `Brick.App()` serves it at `/openapi.json`.
 */
export function generateOpenApiSpec({
  title = OPENAPI_DEFAULTS.title,
  version = OPENAPI_DEFAULTS.version,
  description = "OpenAPI specification of the Brick services.",
  prefix = "/api",
  services,
}: OpenApiOptions): Json {
  const paths: Json = {};
  const schemas: Json = { ErrorEnvelope };
  let authorizes = false;
  const toJson = (schema: Schema.ConstraintCodec<any, any>) => {
    const { schema: root, definitions } = toJsonSchemaDocument(schema);
    // A name as a `$ref` writes it: a JSON pointer inside a URI.
    const unescaped = (name: string) =>
      decodeURIComponent(name).replaceAll("~1", "/").replaceAll("~0", "~");
    // OpenAPI allows only these characters in a component's name.
    const keys = new Map<string, string>();
    for (const name of Object.keys(definitions)) {
      let key = name.replace(/[^\w.-]/g, "_");
      while ([...keys.values()].includes(key)) key += "_";
      keys.set(name, key);
    }
    const rewrite = (value: any): any =>
      Array.isArray(value)
        ? value.map(rewrite)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value).map(([key, item]) => [
                key,
                key === "$ref" && typeof item === "string"
                  ? item.replace(
                      /[^/]+$/,
                      (name) => keys.get(unescaped(name)) ?? name,
                    )
                  : rewrite(item),
              ]),
            )
          : value;
    // A name already holding another definition (or a schema pointing at one) gets a new name.
    for (let changed = true; changed;) {
      changed = false;
      for (const [name, definition] of Object.entries(definitions)) {
        const held = schemas[keys.get(name)!];
        if (held === undefined) continue;
        if (JSON.stringify(held) === JSON.stringify(rewrite(definition)))
          continue;
        const base = name.replace(/[^\w.-]/g, "_");
        let n = 2;
        while (
          `${base}${n}` in schemas ||
          [...keys.values()].includes(`${base}${n}`)
        )
          n++;
        keys.set(name, `${base}${n}`);
        changed = true;
      }
    }
    for (const [name, definition] of Object.entries(definitions))
      schemas[keys.get(name)!] ??= rewrite(definition);
    return rewrite(root) as Json;
  };
  const propertiesOf = (root: Json) => {
    const target = root.$ref
      ? schemas[String(root.$ref).split("/").pop()!]
      : root;
    return {
      properties: (target?.properties ?? {}) as Json,
      required: (target?.required ?? []) as string[],
    };
  };

  // `service · resource` groups, by service, in the order their routes come.
  const groups = new Map<string, Map<string, string>>();
  const { routes, bindings } = describeRoutes(services, prefix);
  for (const [index, route] of routes.entries()) {
    const { action } = bindings[index]!;
    const { resource } = actionOwners(action);
    // Resource routes group under `service · resource`.
    const group = resource ? `${route.service} · ${resource}` : route.service;
    if (resource) {
      const own = groups.get(route.service) ?? new Map<string, string>();
      groups.set(route.service, own);
      own.set(
        group,
        `Routes of resource '${resource}' in service '${route.service}'`,
      );
    }
    const { input, output, errors } = action.config;
    const authorize = action.guarded;
    const method = route.method.toLowerCase();
    const pathParams = pathParamNames(route.path);
    // A webhook's path parameters go to `verify`, not into its input, so an input field of the same name stays.
    const merged = action.webhook ? [] : pathParams;
    const successStatus = action.config.status ?? 200;
    const responses: Json = {
      [String(successStatus)]: {
        description: "Successful response",
        // 204 and 205 answer without a body.
        ...(output &&
          successStatus !== 204 &&
          successStatus !== 205 && {
            content: { "application/json": { schema: toJson(output) } },
          }),
      },
    };
    const alternatives = new Set<string>();
    const addError = (code: string, status: number, message: string) => {
      const key = `${status}:${code}`;
      if (alternatives.has(key)) return;
      alternatives.add(key);
      const schema = {
        allOf: [
          { $ref: "#/components/schemas/ErrorEnvelope" },
          {
            type: "object",
            properties: { code: { const: code }, status: { const: status } },
          },
        ],
      };
      const existing = responses[String(status)];
      if (existing) {
        existing.description += `; ${message}`;
        existing.content["application/json"].schema.oneOf.push(schema);
      } else
        responses[String(status)] = {
          description: message,
          content: { "application/json": { schema: { oneOf: [schema] } } },
        };
    };
    if (input) addError("VALIDATION_FAILED", 400, "Validation error");
    if (authorize) {
      authorizes = true;
      addError("UNAUTHORIZED", 401, "Authentication required");
      addError("FORBIDDEN", 403, "Access denied");
    }
    const { webhook } = action;
    if (webhook) {
      addError("UNAUTHORIZED", 401, "Webhook verification failed");
      addError(
        "PAYLOAD_TOO_LARGE",
        413,
        `Body over ${webhook.maxBodyBytes} bytes`,
      );
      if (webhook.replay) {
        addError(
          "CONFLICT",
          409,
          "Another delivery of this event is being handled; retry later",
        );
        addError(
          "SERVICE_UNAVAILABLE",
          503,
          "Webhook storage is unavailable; retry later",
        );
      }
    }
    if (action.config.rateLimit) {
      addError(
        "RATE_LIMITED",
        429,
        "Too many calls; retry after Retry-After seconds",
      );
      responses["429"].headers = {
        "Retry-After": {
          description: "Seconds until the window resets",
          schema: { type: "integer", minimum: 1 },
        },
      };
      if (
        ([action.config.rateLimit].flat() as RateLimit[]).some(
          ({ whenStorageDown }) => whenStorageDown === "reject",
        )
      ) {
        const unavailable = "Rate limit storage is unavailable; retry later";
        addError("SERVICE_UNAVAILABLE", 503, unavailable);
        // A replay webhook declared the same 503 first; keep both texts.
        if (!responses["503"].description.includes(unavailable))
          responses["503"].description += `; ${unavailable}`;
        responses["503"].headers = { "Retry-After": retryAfterHeader };
      }
    }
    if (action.config.dashboard === true)
      addError("UNAUTHORIZED", 401, "Only for the dashboard");
    for (const cls of errors ?? [])
      addError(classCode(cls), classStatus(cls)!, classDescription(cls));
    addError("INTERNAL_SERVER_ERROR", 500, "Internal server error");
    if (output) addError("VALIDATION_FAILED", 500, "Output validation error");

    const operation: Json = {
      operationId: `${route.service}_${action.name}_${method}`,
      summary: `${route.service}.${action.name}`,
      description:
        action.config.description ??
        `Execute action '${action.name}' on service '${route.service}'`,
      tags: [...new Set([group, ...(action.config.tags ?? [])])],
      ...(webhook && { "x-brick-webhook": true }),
      ...(route.plugin && { "x-brick-plugin": route.plugin }),
      ...(resource && { "x-brick-resource": resource }),
      responses,
    };
    const root = input && toJson(input);
    const { properties, required } = root
      ? propertiesOf(root)
      : { properties: {}, required: [] };
    // A file is not JSON: the document says binary, and the body is a multipart form.
    const files = input ? fileFields(input) : [];
    for (const { key, many, description } of files) {
      const file = {
        type: "string",
        format: "binary",
        ...(description && { description }),
      };
      const field =
        properties[key]?.anyOf?.find((item: Json) => item.type === "array") ??
        properties[key];
      properties[key] = many
        ? {
            type: "array",
            items: file,
            ...(field?.minItems !== undefined && { minItems: field.minItems }),
            ...(field?.maxItems !== undefined && { maxItems: field.maxItems }),
          }
        : file;
    }
    const parameters: Json[] = [...new Set(pathParams)].map((name) => ({
      name,
      in: "path",
      required: true,
      schema: (merged.includes(name) && properties[name]) || {
        type: "string",
      },
    }));
    if (root && route.inputSource === "query") {
      for (const [name, schema] of Object.entries(properties))
        if (!merged.includes(name))
          parameters.push({
            name,
            in: "query",
            required: required.includes(name),
            schema,
          });
    } else if (root) {
      const strict = action.config.strict ?? true;
      const closed = closeObjects(
        merged.length
          ? {
              ...(root.$ref
                ? schemas[String(root.$ref).split("/").pop()!]
                : root),
              properties: Object.fromEntries(
                Object.entries(properties).filter(([n]) => !merged.includes(n)),
              ),
              required: required.filter((n) => !merged.includes(n)),
            }
          : root,
        strict,
      );
      // A named schema may serve an output too, so the body closes it where it points at it.
      const body =
        strict && closed.$ref
          ? { ...closed, unevaluatedProperties: false }
          : closed;
      operation.requestBody = {
        required: true,
        content: {
          [files.length ? "multipart/form-data" : "application/json"]: {
            schema: body,
          },
          ...(webhook && {
            "application/x-www-form-urlencoded": { schema: body },
          }),
        },
      };
    }
    if (parameters.length) operation.parameters = parameters;
    if (authorize) operation.security = [{ bearerAuth: [] }];
    (paths[toOpenApiPath(route.path)] ??= {})[method] = operation;
  }

  // The declared events, by name, with their payload schemas.
  const events = Object.fromEntries(
    services.flatMap((service) =>
      Object.values(service.events).map((ref) => [
        ref.name,
        {
          service: service.name,
          payload: toJson(ref.schema),
          ...(ref.plugin ? { "x-brick-plugin": ref.plugin } : {}),
        },
      ]),
    ),
  );
  const spec = {
    openapi: "3.1.0",
    info: { title, version, description },
    paths,
    tags: services.flatMap((service) => [
      {
        name: service.name,
        description: `Actions exposed by '${service.name}' service`,
      },
      ...[...(groups.get(service.name) ?? [])].map(([name, description]) => ({
        name,
        description,
      })),
    ]),
    ...(Object.keys(events).length && { "x-brick-events": events }),
    components: {
      schemas,
      ...(authorizes && {
        securitySchemes,
      }),
    },
  };
  return JSON.parse(
    JSON.stringify(spec).replaceAll("#/$defs/", "#/components/schemas/"),
  );
}

/** What an operation's `security: [{ bearerAuth: [] }]` names. */
export const securitySchemes = {
  bearerAuth: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description: "Enter your Bearer authentication token",
  },
};

const ErrorEnvelope = {
  type: "object",
  required: ["name", "code", "message", "status", "requestId"],
  properties: {
    name: { type: "string" },
    code: { type: "string" },
    message: { type: "string" },
    status: { type: "integer" },
    requestId: { type: "string" },
    details: {},
    errors: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "message"],
        properties: { path: { type: "string" }, message: { type: "string" } },
      },
    },
  },
};
