// macOS gives a port whose server listens on every address to a program that asks for one of 127.0.0.1 alone, and the
// tests would then talk to that. So a server takes a port that the system hands to nobody, and proves that it is there.
import { createServer, get } from "node:http";
import { Effect } from "effect";

const HOSTS = ["127.0.0.1", "::1"];
export const token = crypto.randomUUID();
/** The endpoint that `isMine` asks. */
export const who = {
  method: "GET",
  path: "/who",
  handler: () => Effect.succeed(token),
};

const binds = (port, host) =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (error) =>
      resolve(["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)),
    );
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });

/** Below the range that Linux and macOS give out, and free on each address. */
export async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    if (
      (await binds(port, HOSTS[0])) &&
      (await binds(port, HOSTS[1])) &&
      (await binds(port))
    )
      return port;
  }
}

const answer = (host, port) =>
  new Promise((resolve) => {
    const options = { host, port, path: "/who", agent: false, timeout: 5000 };
    const request = get(options, (response) => {
      let text = "";
      response.on("data", (part) => (text += part));
      response.on("end", () => resolve(text));
      // Also one that is cut off.
      response.on("error", () => {});
      response.on("close", () => resolve(undefined));
    });
    request.on("timeout", () => request.destroy());
    // Nothing is there, as on a machine without IPv6.
    request.on("error", () => resolve(undefined));
  });

/** Whether this process answers at the addresses that the tests use. */
export async function isMine(port) {
  const [v4, v6 = v4] = await Promise.all(
    HOSTS.map((host) => answer(host, port)),
  );
  return v4 === token && v6 === token;
}

/** Listens with `listen` until the server at its port is this one. */
export async function listenOwn(listen) {
  for (;;) {
    const port = await freePort();
    try {
      await listen(port);
    } catch (error) {
      // Taken since. Bun says it here.
      if (error.code !== "EADDRINUSE") throw error;
      continue;
    }
    if (await isMine(port)) return port;
  }
}
