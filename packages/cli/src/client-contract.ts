import { createHash } from "node:crypto";
import type { Service } from "@brickkit/core";
import type {
  BrickClientAction,
  BrickClientSocket,
} from "@brickkit/core/client";
import type { BrickApp } from "@brickkit/core";
import { isEffectApp } from "./app-guard";
import { loadCore } from "./core";
import { jsonToSocketSchema } from "./effect-schema";

interface ContractAction {
  readonly name: string;
  readonly method: BrickClientAction["config"]["method"];
  readonly path: string;
  readonly plugin?: string;
  readonly resource?: string;
  /** Where the typed client puts the action, when a plugin names it. */
  readonly clientPath?: readonly string[];
  /** JSON Schema documents, or TypeBox schemas, which are the same. */
  readonly input?: unknown;
  readonly output?: unknown;
  readonly errors: readonly string[];
}

interface ContractSocket {
  readonly name: string;
  readonly path: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly output: Readonly<Record<string, unknown>>;
  readonly errors: readonly string[];
  /** A schema as the browser's contract holds it, to check what the server sends. */
  readonly serialize: (schema: unknown) => unknown;
}

/** What a contract is generated from: each service's routes and sockets, with the schemas of what travels. */
interface ContractSource {
  readonly services: readonly {
    readonly name: string;
    readonly actions: readonly ContractAction[];
    readonly sockets: readonly ContractSocket[];
  }[];
}

/** What `app.clientContract()` of an Effect app returns: routes and sockets, flat, with JSON Schemas. */
export interface ClientContractSource {
  readonly actions: readonly (ContractAction & { readonly service: string })[];
  readonly sockets: readonly (Omit<ContractSocket, "serialize"> & {
    readonly service: string;
  })[];
}

/** The contract of a core app: the services' actions and sockets, as their TypeBox schemas hold them. */
function classicSource(app: BrickApp): ContractSource {
  const {
    actionOwners,
    getActionRoute,
    getPluginActionRoute,
    isWebhook,
    serializeSocketSchema,
  } = loadCore();
  const { services, prefix } = app.definition;
  return {
    services: services.map((service: Service<any, any>) => ({
      name: service.name,
      actions: service.listActions().flatMap((action) => {
        if (isWebhook(action)) return [];
        const route = getActionRoute(action, prefix);
        if (route === false) return [];
        const pluginRoute = getPluginActionRoute(action, prefix) || undefined;
        const { input, output, errors } = action.config;
        return [
          {
            name: action.name,
            method: route.method,
            path: route.path,
            ...actionOwners(action),
            ...(pluginRoute?.clientPath && {
              clientPath: pluginRoute.clientPath,
            }),
            input,
            output,
            errors: Object.keys(errors ?? {}),
          },
        ];
      }),
      sockets: service.listSockets().map((socket) => {
        const route = app.definition.sockets.find(
          (route) =>
            route.service === service.name && route.name === socket.schema.name,
        );
        if (!route)
          throw new Error(
            `Brick client: missing socket route '${service.name}.${socket.schema.name}'`,
          );
        return {
          name: socket.schema.name,
          path: route.path,
          input: socket.input,
          output: socket.output,
          errors: Object.keys(socket.errors ?? {}),
          serialize: (schema: unknown) =>
            serializeSocketSchema(schema as never),
        };
      }),
    })),
  };
}

/** The contract of an Effect app, which holds JSON Schemas and no TypeBox. */
function effectSource(
  app: BrickApp & { clientContract(): ClientContractSource },
) {
  const { actions, sockets } = app.clientContract();
  return {
    services: app.definition.services.map((service) => ({
      name: service.name,
      actions: actions.filter((action) => action.service === service.name),
      sockets: sockets
        .filter((socket) => socket.service === service.name)
        .map((socket) => ({ ...socket, serialize: jsonToSocketSchema })),
    })),
  } satisfies ContractSource;
}

/**
 * Core types a TypeBox object as its declared keys, though it accepts others.
 * An Effect payload that says the same with `StructWithRest(..., [Record(String, Unknown)])`
 * (to keep the extra keys it receives) holds an `allOf` of an object that takes anything: drop it from
 * the type, so `data.undeclared` does not typecheck, as in core. A typed rest stays.
 */
function withoutFreeRest(node: any): any {
  if (Array.isArray(node)) return node.map(withoutFreeRest);
  if (!node || typeof node !== "object") return node;
  const free = (member: any) =>
    member?.type === "object" &&
    !member.properties &&
    Object.keys(member.additionalProperties ?? { x: 1 }).length === 0 &&
    Object.keys(member).every((key) =>
      ["type", "additionalProperties"].includes(key),
    );
  return Object.fromEntries(
    Object.entries(node).flatMap(([key, value]) => {
      if (key !== "allOf") return [[key, withoutFreeRest(value)]];
      const rest = (value as any[]).filter((member) => !free(member));
      return rest.length ? [[key, withoutFreeRest(rest)]] : [];
    }),
  );
}

/**
 * Generate browser metadata and transport types from the app's selected services.
 *
 * An Effect app's file also types `useService` from `@brickkit/effect`, which
 * a file that cannot import that package (a client-only package) must leave
 * out: `serverTypes: false` writes core's footer.
 */
export function generateClientContract(
  app: BrickApp,
  options: { serverTypes?: boolean } = {},
): string {
  const source = isEffectApp(app) ? effectSource(app) : classicSource(app);
  const contract: Record<string, any> = Object.create(null);
  const types: Record<string, any> = Object.create(null);
  const effect = isEffectApp(app);
  const schemas = new SchemaTypes(effect);
  for (const service of source.services) {
    addServiceActions(service, contract, types, schemas);
    for (const socket of service.sockets) {
      try {
        const metadata: BrickClientSocket = {
          kind: "socket",
          name: socket.name,
          serviceName: service.name,
          config: { path: socket.path },
          output: Object.fromEntries(
            Object.entries(socket.output).map(([key, schema]) => [
              key,
              socket.serialize(schema),
            ]),
          ),
        };
        const payloads = (map: typeof socket.input) =>
          `{ ${Object.entries(map)
            .map(
              ([key, schema]) =>
                `${JSON.stringify(key)}: ${schemas.generate(effect ? withoutFreeRest(schema) : schema)}`,
            )
            .join("; ")} }`;
        insertAction(
          contract[service.name],
          types[service.name],
          metadata,
          `BrickClientSocket<${payloads(socket.input)}, ${payloads(socket.output)}, ${errorsType(socket.errors)}>`,
        );
      } catch (error) {
        throw new Error(
          `Brick client: cannot generate socket '${service.name}.${socket.name}': ${String(error)}`,
        );
      }
    }
  }
  const hasSockets = source.services.some((service) => service.sockets.length);
  return `// Generated by Brick. Do not edit.
import type { BrickClientAction${hasSockets ? ", BrickClientSocket" : ""} } from "@brickkit/core/client";

${schemas.renderContract(namespaceType(types))}

export const contract: AppContract = JSON.parse(${JSON.stringify(JSON.stringify(contract))});

// Types useService(service) on the server from this contract.
declare module "@brickkit/core/client" {
  interface BrickServices extends AppContract {}
}
${
  isEffectApp(app) && options.serverTypes !== false
    ? `// An augmented module has to be in the program, even where nothing imports it.
import type {} from "@brickkit/effect";

declare module "@brickkit/effect" {
  interface BrickServices extends AppContract {}
}
`
    : ""
}`;
}

function addServiceActions(
  service: ContractSource["services"][number],
  contract: Record<string, any>,
  types: Record<string, any>,
  schemas: SchemaTypes,
) {
  const namespace: Record<string, any> =
    contract[service.name] ?? Object.create(null);
  const namespaceTypes: Record<string, any> =
    types[service.name] ?? Object.create(null);
  contract[service.name] = namespace;
  types[service.name] = namespaceTypes;
  for (const action of service.actions) {
    const { input, output, errors, clientPath } = action;
    let inputType: string;
    let outputType: string;
    try {
      inputType = input ? schemas.generate(input) : "unknown";
      outputType = output ? schemas.generate(output) : "unknown";
    } catch (error) {
      throw new Error(
        `Brick client: cannot generate '${service.name}.${action.name}': ${(error as Error).message}`,
      );
    }
    const metadata: BrickClientAction = {
      kind: "action",
      name: action.name,
      serviceName: service.name,
      ...(action.plugin !== undefined && { plugin: action.plugin }),
      ...(action.resource !== undefined && { resource: action.resource }),
      config: { path: action.path, method: action.method },
    };
    insertAction(
      clientPath ? contract : namespace,
      clientPath ? types : namespaceTypes,
      metadata,
      actionType(inputType, outputType, errors),
      clientPath,
    );
  }
}

function insertAction(
  node: Record<string, any>,
  typeNode: Record<string, any>,
  metadata: BrickClientAction | BrickClientSocket,
  type: string,
  clientPath?: readonly string[],
) {
  const segments = clientPath ?? metadata.name.split(".");
  for (const segment of segments.slice(0, -1)) {
    if (
      Object.hasOwn(typeNode, segment) &&
      typeof typeNode[segment] === "string"
    ) {
      throw new Error(
        `Brick client: action namespace collision at '${metadata.serviceName}.${metadata.name}'`,
      );
    }
    node[segment] ??= Object.create(null);
    typeNode[segment] ??= Object.create(null);
    node = node[segment];
    typeNode = typeNode[segment];
  }
  const leaf = segments.at(-1)!;
  if (Object.hasOwn(node, leaf))
    throw new Error(
      `Brick client: action namespace collision at '${metadata.serviceName}.${metadata.name}'`,
    );
  node[leaf] = metadata;
  typeNode[leaf] = type;
}

function actionType(
  input: string,
  output: string,
  errors: readonly string[],
): string {
  return `BrickClientAction<${input}, ${output}, ${errorsType(errors)}>`;
}

function errorsType(codes: readonly string[]): string {
  return codes.length
    ? `Record<${codes.map((code) => JSON.stringify(code)).join(" | ")}, { message: string; status?: number }>`
    : "{}";
}

function namespaceType(node: Record<string, any>): string {
  return `{\n${Object.entries(node)
    .map(
      ([key, value]) =>
        `  ${JSON.stringify(key)}: ${typeof value === "string" ? value : namespaceType(value)};`,
    )
    .join("\n")}\n}`;
}

// Emit transport types from schemas, rather than importing backend callbacks or databases.
class SchemaTypes {
  /** @param nameDefinitions - Name an alias after its entry in `$defs`: an Effect app names them, a TypeBox one does not. */
  constructor(private readonly nameDefinitions = false) {}

  private readonly aliases = new Map<string, string>();
  private readonly names = new Set([
    "AppContract",
    "BrickClientAction",
    "BrickClientSocket",
    "contract",
  ]);

  // Internal tokens cannot occur in JSON-escaped property names or literals.
  private readonly fragments: { body: string; size: number; hash: string }[] =
    [];
  private readonly fragmentIds = new Map<string, number>();

  private fragment(body: string): string {
    let id = this.fragmentIds.get(body);
    if (id === undefined) {
      id = this.fragments.length;
      const size =
        body.replace(/\0(\d+)\0/g, "").length +
        [...body.matchAll(/\0(\d+)\0/g)].reduce(
          (total, match) => total + this.fragments[Number(match[1])]!.size,
          0,
        );
      const shape = body.replace(
        /\0(\d+)\0/g,
        (_, child) => this.fragments[Number(child)]!.hash,
      );
      const hash = createHash("sha256").update(shape).digest("hex");
      this.fragments.push({ body, size, hash });
      this.fragmentIds.set(body, id);
    }
    return `\0${id}\0`;
  }

  renderContract(contract: string): string {
    const uses = this.fragments.map(() => 0);
    const count = (body: string, multiplier: number) => {
      for (const match of body.matchAll(/\0(\d+)\0/g))
        uses[Number(match[1])]! += multiplier;
    };
    count(contract, 1);
    for (const body of this.aliases.values()) count(body, 1);
    // Whether naming a type saves more text than its declaration costs.
    const worthSharing = (id: number, size: number, name: string) =>
      uses[id]! > 1 &&
      (uses[id]! - 1) * size >
        uses[id]! * name.length + `export type ${name} = ;\n\n`.length;
    const shared = new Map<number, string>();
    // Parents are interned after their children. Once a parent is shared, its
    // children occur only once in its declaration, avoiding overlapping savings.
    for (let id = this.fragments.length - 1; id >= 0; id--) {
      const { body, size, hash } = this.fragments[id]!;
      const nameBase = `BrickSchema_${hash.slice(0, 12)}`;
      let name = nameBase;
      let suffix = 2;
      while (this.names.has(name)) name = `${nameBase}_${suffix++}`;
      if (worthSharing(id, size, name)) {
        this.names.add(name);
        shared.set(id, name);
      }
      count(body, shared.has(id) ? 1 : uses[id]!);
    }
    const rendered: string[] = [];
    const declarations: string[] = [];
    for (let id = 0; id < this.fragments.length; id++) {
      const body = this.fragments[id]!.body.replace(
        /\0(\d+)\0/g,
        (_, child) => rendered[Number(child)]!,
      );
      const name = shared.get(id);
      // Child aliases can make a parent too small to justify sharing it.
      if (name && worthSharing(id, body.length, name)) {
        declarations.push(`export type ${name} = ${body};\n\n`);
        rendered.push(name);
      } else rendered.push(body);
    }
    const render = (body: string) =>
      body.replace(/\0(\d+)\0/g, (_, id) => rendered[Number(id)]!);
    return (
      declarations.join("") +
      [...this.aliases]
        .map(([name, type]) => `export type ${name} = ${render(type)};\n\n`)
        .join("") +
      `export type AppContract = ${render(contract)};`
    );
  }

  generate(root: any): string {
    // IDs belong to this schema document. Separate actions may reuse the same ID.
    const ids = new Map<string, any>();
    const references: { ref: string; base: any }[] = [];
    const resources = new Map<unknown, any>();
    // The names a document gives its definitions: Effect names them and sets no title.
    const definitionNames = new Map<unknown, string>();
    const active = new Set<unknown>();
    const visit = (schema: any, base: any) => {
      if (!schema || typeof schema !== "object" || active.has(schema)) return;
      const currentBase =
        typeof schema.$id === "string" && schema.$id ? schema : base;
      if (!resources.has(schema)) resources.set(schema, currentBase);
      if (typeof schema.$ref === "string")
        references.push({ ref: schema.$ref, base: currentBase });
      active.add(schema);
      try {
        if (typeof schema.$id === "string" && schema.$id)
          ids.set(schema.$id, schema);
        for (const key of [
          "properties",
          "patternProperties",
          "$defs",
          "definitions",
        ]) {
          for (const [name, child] of Object.entries(schema[key] ?? {})) {
            if (
              this.nameDefinitions &&
              (key === "$defs" || key === "definitions")
            )
              definitionNames.set(child, name);
            visit(child, currentBase);
          }
        }
        for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
          for (const child of schema[key] ?? []) visit(child, currentBase);
        }
        for (const key of ["items", "additionalProperties", "not"]) {
          if (Array.isArray(schema[key]))
            schema[key].forEach((child: any) => visit(child, currentBase));
          else visit(schema[key], currentBase);
        }
      } finally {
        active.delete(schema);
      }
    };
    visit(root, root);

    const resolve = (reference: string, base: any): any => {
      const hashIndex = reference.indexOf("#");
      const id = hashIndex === -1 ? reference : reference.slice(0, hashIndex);
      const fragment =
        hashIndex === -1 ? undefined : reference.slice(hashIndex + 1);
      let target = id ? ids.get(id) : base;
      if (fragment) {
        if (!fragment.startsWith("/")) return undefined;
        try {
          for (const part of decodeURIComponent(fragment).slice(1).split("/")) {
            const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
            if (!target || !Object.hasOwn(target, key)) return undefined;
            target = target[key];
          }
        } catch {
          return undefined;
        }
      }
      return typeof target === "boolean" ||
        (target && typeof target === "object")
        ? target
        : undefined;
    };
    const targets = new Set(
      references
        .map(({ ref, base }) => resolve(ref, base))
        .filter((value) => value !== undefined),
    );
    const names = new Map<any, string>();
    const emit = (schema: any, inline = false, base: any = root): string => {
      const body = emitInline(schema, inline, base);
      // References already have document-scoped aliases; scalars stay inline.
      if (
        schema &&
        !schema.$ref &&
        !Object.hasOwn(schema, "const") &&
        (schema.anyOf ||
          schema.oneOf ||
          schema.allOf ||
          schema.enum?.length > 1 ||
          schema.type === "array" ||
          schema.type === "object")
      )
        return this.fragment(body);
      return body;
    };
    const emitInline = (schema: any, inline: boolean, base: any): string => {
      if (schema === undefined || schema === true) return "unknown";
      if (schema === false || (schema.not && !Object.keys(schema.not).length))
        return "never";
      const currentBase =
        schema &&
        typeof schema === "object" &&
        typeof schema.$id === "string" &&
        schema.$id
          ? schema
          : base;
      if (!inline && targets.has(schema)) {
        const existing = names.get(schema);
        if (existing) return existing;
        // Titles and definition names provide readable names; generated TypeBox IDs remain usable fallbacks.
        const hint =
          schema.title ?? schema.$id ?? definitionNames.get(schema) ?? "Schema";
        let nameBase = String(hint).replace(/[^a-zA-Z0-9_$]/g, "_");
        if (!/^[a-zA-Z_$]/.test(nameBase)) nameBase = `Schema_${nameBase}`;
        nameBase = `Brick${nameBase}`;
        let name = nameBase;
        let suffix = 2;
        while (this.names.has(name)) {
          name = `${nameBase}_${suffix}`;
          suffix += 1;
        }
        this.names.add(name);
        names.set(schema, name);
        // names is reserved before the body is rendered, so recursive refs terminate.
        this.aliases.set(name, emit(schema, true, currentBase));
        return name;
      }
      if (schema.$ref) {
        const target = resolve(schema.$ref, currentBase);
        if (target === undefined)
          throw new Error(`unresolved schema reference '${schema.$ref}'`);
        const targetBase =
          target && typeof target === "object"
            ? (resources.get(target) ?? root)
            : currentBase;
        return emit(target, false, targetBase);
      }
      if (Object.hasOwn(schema, "const")) return JSON.stringify(schema.const);
      if (schema.enum) {
        const members = schema.enum.map((value: unknown) =>
          JSON.stringify(value),
        );
        // As a union of literals is: core's `Union` of `Literal`s is `("A" | "B")`.
        return members.length > 1
          ? `(${members.join(" | ")})`
          : members[0] || "never";
      }
      if (schema.anyOf || schema.oneOf)
        return `(${(schema.anyOf ?? schema.oneOf).map((child: any) => emit(child, false, currentBase)).join(" | ")})`;
      if (schema.allOf) {
        // An Effect object with a rest type holds its own keys beside `allOf`.
        const { allOf, ...own } = schema;
        const parts = allOf.map((child: any) =>
          emit(child, false, currentBase),
        );
        // TypeBox's `Intersect` names `type: "object"` and no keys: it adds nothing.
        if (
          own.properties !== undefined ||
          own.patternProperties !== undefined ||
          own.additionalProperties !== undefined
        )
          parts.unshift(emit(own, false, currentBase));
        return `(${parts.join(" & ")})`;
      }
      switch (schema.type) {
        case "string":
          return schema.format === "binary" ? "Blob" : "string";
        case "number":
        case "integer":
          return "number";
        case "boolean":
          return "boolean";
        case "null":
          return "null";
        case "undefined":
        case "void":
          return "undefined";
        case "array":
          if (schema.prefixItems)
            return `[${[
              ...schema.prefixItems.map((child: any) =>
                emit(child, false, currentBase),
              ),
              ...(schema.items && typeof schema.items === "object"
                ? [`...Array<${emit(schema.items, false, currentBase)}>`]
                : []),
            ].join(", ")}]`;
          if (Array.isArray(schema.items))
            return `[${schema.items.map((child: any) => emit(child, false, currentBase)).join(", ")}]`;
          return `Array<${emit(schema.items, false, currentBase)}>`;
        case "object": {
          // No keys and no key rule, as `Schema.Record(Schema.String, Schema.Unknown)` is: any key.
          if (
            schema.properties === undefined &&
            schema.patternProperties === undefined &&
            schema.additionalProperties === undefined
          )
            return "{ [key: string]: unknown }";
          const entries = Object.entries(schema.properties ?? {});
          const properties = entries.map(
            ([key, value]) =>
              `${JSON.stringify(key)}${schema.required?.includes(key) ? "" : "?"}: ${emit(value, false, currentBase)};`,
          );
          // additionalProperties applies to keys matched by neither properties
          // nor patternProperties, so union it instead of discarding it.
          const indexParts = Object.values(schema.patternProperties ?? {}).map(
            (child) => emit(child, false, currentBase),
          );
          if (schema.additionalProperties) {
            indexParts.push(
              emit(schema.additionalProperties, false, currentBase),
            );
          }
          let indexType: string | undefined;
          if (indexParts.length) {
            // TS index signatures must also cover declared keys, so widen
            // with their types; otherwise the intersection below rejects
            // valid values. Over-approximating is safe: the server validates.
            for (const [, value] of entries) {
              const propType = emit(value, false, currentBase);
              if (!indexParts.includes(propType)) indexParts.push(propType);
            }
            indexType = indexParts.join(" | ");
          }
          const object = `{ ${properties.join(" ")} }`;
          if (indexType) {
            const index = `{ [key: string]: ${indexType} }`;
            return properties.length ? `${object} & ${index}` : index;
          }
          return object;
        }
        case undefined:
          return "unknown";
        default:
          throw new Error(`unsupported transport schema type '${schema.type}'`);
      }
    };
    return emit(root);
  }
}
