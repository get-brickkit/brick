import type { AnySchema, ErrorClasses, Service } from "@brickkit/core";
import {
  type AppPart,
  declareSocket,
  type Declarable,
  type Declared,
  type PartKind,
} from "@brickkit/core/part";
import {
  defineRawSocket,
  mountRawSockets,
  type RawSocketConfig,
  type RawSocketHandle,
  type RawSocketMessage,
  type RegisteredRawSocket,
} from "./raw-socket";
import { defineServiceSocket, localBroker, socketPath } from "./socket";
import { mountSockets } from "./socket-server";
import type {
  BrickSocketHandle,
  RegisteredSocket,
  SocketConfig,
  SocketPayloads,
  SocketSchemas,
} from "./socket-types";

/** One declaration: a typed socket or a raw one. They share the names and the routes of a service. */
interface Declaration extends Declarable {
  readonly typed?: RegisteredSocket;
  readonly raw?: RegisteredRawSocket;
}

/** The part of one app: what its services declared, by service and in the order they did. */
function socketPart(declared: readonly Declared<Declaration>[]): AppPart {
  const names = [...new Set(declared.map(({ service }) => service))];
  const services = names.map((name) => {
    const own = declared.filter(({ service }) => service === name);
    return {
      name,
      listSockets: () => own.flatMap(({ typed }) => typed ?? []),
      listRawSockets: () => own.flatMap(({ raw }) => raw ?? []),
    };
  });
  return {
    sockets: {
      describe: (prefix) =>
        services.flatMap((service) =>
          service.listSockets().map((socket) => ({
            service: service.name,
            path: socketPath(prefix, service.name, socket),
            schema: socket.schema,
            input: socket.input,
            output: socket.output,
            errors: socket.errors,
          })),
        ),
      localBroker,
      mount(options) {
        const raw = mountRawSockets({ ...options, services });
        return {
          ...mountSockets({ ...options, services, raw }),
          broker: options.broker,
          rawPaths: raw.paths,
          drain: raw.drain,
          stats: raw.stats,
        };
      },
    },
  };
}

const KIND: PartKind<Declaration> = {
  name: "socket",
  url: import.meta.url,
  part: socketPart,
};

/**
 * Declare a WebSocket on the service, served at `/api/<service>/<socket>`
 * by `app.listen`. Its events are typed by Schemas, its handlers return Effects.
 * The result sends to rooms: `yield* live.emit("doc:1", "message", payload)`.
 *
 * @throws When the service has a socket of that name, or the config is wrong.
 * @example
 * export const live = socket(chat, {
 *   name: "live",
 *   input: { say: Schema.String },
 *   output: { said: Schema.String },
 *   handlers: { say: ({ input, socket }) => socket.emit("lobby", "said", input) },
 * });
 */
export function socket<
  TCtx,
  const I extends SocketSchemas,
  const O extends SocketSchemas,
  const TErrors extends ErrorClasses = readonly [],
>(
  service: Service<string, TCtx, any, any, any, any, any, any>,
  config: SocketConfig<I, O, TCtx, TErrors>,
): BrickSocketHandle<SocketPayloads<O>> {
  return declareSocket(service, KIND, config.name, (host, core) => {
    core.refuseIgnored(
      "socket",
      `Service "${host.name}" socket '${config.name}'`,
      config as unknown as Record<string, unknown>,
    );
    // A public socket skips the middleware, so it opens with no actor and its guard decides.
    const resolve = config.public ? host.resolveContext : host.resolveRequest;
    return {
      name: config.name,
      typed: defineServiceSocket(
        host.name,
        config,
        (request) => resolve({ request }) as never,
        !config.public && host.middleware.length > 0,
        core,
      ),
    };
  }).typed!.handle;
}

/**
 * Declare a route for a third party's WebSocket client, such as a telephony
 * media stream: a plain upgrade without `brick.v1`, with frames exactly as
 * sent. Served at `/api/<service>/<name>` by `app.listen`, and shown only by
 * `app.rawSockets()`. `ctx` is resolved once at the upgrade. Callbacks return
 * Effects, `schema` is an Effect Schema.
 *
 * @throws When the service has a socket of that name, or the config is wrong.
 */
export function rawSocket<
  TCtx,
  const S extends AnySchema | undefined = undefined,
  Parsed = never,
  State = {},
>(
  service: Service<string, TCtx, any, any, any, any, any, any>,
  config: RawSocketConfig<TCtx, State, RawSocketMessage<S, Parsed>, S, Parsed>,
): RawSocketHandle {
  return declareSocket(service, KIND, config.name, (host, core) => {
    core.refuseIgnored(
      "rawSocket",
      `Service "${host.name}" socket '${config.name}'`,
      config as unknown as Record<string, unknown>,
    );
    const resolve = config.public ? host.resolveContext : host.resolveRequest;
    return {
      name: config.name,
      raw: defineRawSocket(
        host.name,
        config as RawSocketConfig<any, any, any, any, any>,
        (request) => resolve({ request }),
        core,
      ),
    };
  }).raw!.handle;
}
