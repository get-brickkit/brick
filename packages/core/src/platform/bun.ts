import type { Platform, ServerHandlers } from "./types";

export const serve: Platform["serve"] = (handlers, { port }) =>
  Bun.serve({
    port,
    fetch: handlers.fetch as (
      request: Request,
      server: unknown,
    ) => ReturnType<ServerHandlers["fetch"]>,
    websocket: (handlers.sockets?.websocket ?? {
      message() {},
    }) as Bun.WebSocketHandler<any>,
  });
