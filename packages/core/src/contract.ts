import type { AnySchema, HttpMethod } from "./action";
import { classCode, classStatus, type ErrorClasses } from "./errors";
import { actionMeta } from "./action-meta";
import { toJsonSchemaDocument } from "./json-schema";
import type { RouteIR } from "./routes";
import type { AnyService } from "./service";
import { socketPath } from "./socket";

/** An error an action or socket declares, as the client sees it: the `code` and `status` it answers with. */
export interface ContractError {
  readonly code: string;
  readonly status: number;
}

const contractErrors = (errors: ErrorClasses | undefined): ContractError[] =>
  (errors ?? []).map((cls) => ({
    code: classCode(cls),
    status: classStatus(cls)!,
  }));

/** A JSON Schema document, as `toJsonSchemaDocument` writes it, with its definitions under `$defs`. */
export type JsonSchema = Record<string, unknown>;

/**
 * What the CLI's client contract is generated from: each action's route and
 * the JSON Schemas of what travels over the wire, and each socket's. The CLI
 * reads it with `app.clientContract()` and holds no copy of `effect`.
 */
export interface ClientContractSource {
  readonly actions: readonly {
    readonly service: string;
    readonly name: string;
    readonly method: HttpMethod;
    readonly path: string;
    readonly plugin?: string;
    readonly resource?: string;
    /** Where the typed client puts the action, when a plugin names it. */
    readonly clientPath?: readonly string[];
    readonly input?: JsonSchema;
    readonly output?: JsonSchema;
    /** The errors the action declares. */
    readonly errors: readonly ContractError[];
  }[];
  readonly sockets: readonly {
    readonly service: string;
    readonly name: string;
    readonly path: string;
    readonly input: Readonly<Record<string, JsonSchema>>;
    readonly output: Readonly<Record<string, JsonSchema>>;
    readonly errors: readonly ContractError[];
  }[];
}

/** Effect objects accept extra keys when decoding. The contract types what a caller sends, so it drops that. */
const withoutOpenObjects = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(withoutOpenObjects);
  if (!node || typeof node !== "object") return node;
  const entries = Object.entries(node as Record<string, unknown>)
    .filter(
      ([key, value]) => !(key === "additionalProperties" && value === true),
    )
    .map(([key, value]) => [key, withoutOpenObjects(value)]);
  return Object.fromEntries(entries);
};

/** The JSON form of a schema: what the client sends and receives. */
export function jsonSchemaOf(schema: AnySchema): JsonSchema {
  const { schema: root, definitions } = toJsonSchemaDocument(schema);
  return withoutOpenObjects(
    Object.keys(definitions).length ? { ...root, $defs: definitions } : root,
  ) as JsonSchema;
}

/**
 * Describe the routes and sockets a client reaches, in service order.
 * `routes` and `bindings` come from `describeRoutes`, so an action a plugin
 * switched off has no route and no entry.
 */
export function describeClientContract(
  services: readonly AnyService[],
  routes: readonly RouteIR[],
  prefix: string,
): ClientContractSource {
  const byAction = new Map(
    routes.map((route) => [`${route.service}\0${route.action}`, route]),
  );
  return {
    actions: services.flatMap((service) =>
      service.listActions().flatMap((action) => {
        const route = byAction.get(`${service.name}\0${action.name}`);
        if (!route || route.kind === "webhook") return [];
        const bound = actionMeta(action).route;
        const { input, output, errors } = action.config;
        return [
          {
            service: service.name,
            name: action.name,
            method: route.method,
            path: route.path,
            ...(bound && { plugin: bound.plugin }),
            ...(bound?.resource !== undefined && { resource: bound.resource }),
            ...(bound?.clientPath && { clientPath: bound.clientPath }),
            ...(input && { input: jsonSchemaOf(input) }),
            ...(output && { output: jsonSchemaOf(output) }),
            errors: contractErrors(errors),
          },
        ];
      }),
    ),
    sockets: services.flatMap((service) =>
      service.listSockets().map((socket) => ({
        service: service.name,
        name: socket.schema.name,
        path: socketPath(prefix, service.name, socket),
        input: Object.fromEntries(
          Object.entries(socket.input).map(([event, schema]) => [
            event,
            jsonSchemaOf(schema),
          ]),
        ),
        output: Object.fromEntries(
          Object.entries(socket.output).map(([event, schema]) => [
            event,
            jsonSchemaOf(schema),
          ]),
        ),
        errors: contractErrors(socket.errors),
      })),
    ),
  };
}
