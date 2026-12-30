// What differs between runtimes. `package.json` picks the file behind `#brick-platform` by export condition.
import type { ListeningServer } from "../server";
import type { HostSocketServer, SocketMount } from "../socket-host";

/** Tells where a request came from: the connection's address, which no header can change. */
export interface PeerServer {
  requestIP(request: Request): { address: string } | null;
}

/** The finished app, as a server takes it. Its rules are all behind `fetch`. */
export interface ServerHandlers {
  /** Answers a request. `undefined` once it upgraded the request with `server`. */
  fetch(
    request: Request,
    server: HostSocketServer & PeerServer,
  ): Response | undefined | Promise<Response | undefined>;
  /** The app's sockets, when it has some. */
  readonly sockets: SocketMount | undefined;
}

export interface PlatformServer extends ListeningServer, PeerServer {
  /** `app.stop()` calls this, after it drains. */
  stop(closeActiveConnections?: boolean): Promise<void>;
  /** How long this request may stay idle. */
  timeout(request: Request, seconds: number): void;
  /** Settles once a server that could not do all of it at once serves. A rejection is what else would have been thrown. */
  readonly listening?: Promise<void>;
}

export interface Platform {
  /** @throws Where the runtime has no server, or the port is taken and it knows that at once. */
  serve(
    handlers: ServerHandlers,
    options: { readonly port: number },
  ): PlatformServer;
}
