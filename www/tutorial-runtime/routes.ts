import type { Route } from "../src/tutorial/protocol";

type Json = Record<string, any>;

/** An example value for a JSON schema: enough for a learner to edit, not a full generator. */
function example(schema: Json | undefined, root: Json, depth = 0): unknown {
  if (!schema || depth > 4) return undefined;
  if (typeof schema.$ref === "string") {
    const target = schema.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce<Json | undefined>((node, key) => node?.[key], root);
    return example(target, root, depth + 1);
  }
  const options = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(options)) return example(options[0], root, depth + 1);
  if (schema.enum) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  switch (schema.type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries<Json>(schema.properties ?? {}))
        if ((schema.required ?? []).includes(key))
          out[key] = example(value, root, depth + 1);
      return out;
    }
    case "array":
      return [];
    case "string":
      return "text";
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    default:
      return undefined;
  }
}

/** The routes every Brick app serves, which its OpenAPI document does not list. */
const builtIn: readonly Route[] = [
  { method: "GET", path: "/_health", summary: "Is the app running" },
  {
    method: "GET",
    path: "/_brick/services",
    summary: "The services and actions",
  },
  { method: "GET", path: "/openapi.json", summary: "The OpenAPI document" },
];

/** The routes in an OpenAPI document, with an example body for each one that takes JSON, then the built-in ones. */
export function routesFromOpenApi(openapi: unknown): Route[] {
  const doc = (openapi ?? {}) as Json;
  const routes: Route[] = [];
  for (const [path, item] of Object.entries<Json>(doc.paths ?? {})) {
    for (const [method, operation] of Object.entries<Json>(item)) {
      if (!/^(get|post|put|patch|delete)$/.test(method)) continue;
      const query = ((operation.parameters ?? []) as Json[])
        .filter((p) => p.in === "query" && p.required)
        .map((p) => `${p.name}=`);
      const body = example(
        operation.requestBody?.content?.["application/json"]?.schema,
        doc,
      );
      routes.push({
        method: method.toUpperCase(),
        path: query.length ? `${path}?${query.join("&")}` : path,
        summary: operation.summary,
        ...(body === undefined ? {} : { body }),
      });
    }
  }
  // Routes that need no id in the path first: the picker's first route is one a learner can send as it is.
  const needsId = (route: Route) => route.path.includes("{");
  return [
    ...routes.filter((route) => !needsId(route)),
    ...routes.filter(needsId),
    ...builtIn,
  ];
}
