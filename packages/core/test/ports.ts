import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Read before `setup.ts` gives the tests a temp folder of their own: every test process must see the claims. */
export const PORT_CLAIMS = join(tmpdir(), "brick-test-ports");
const serve = Bun.serve;

/** Claim a port for this process. A claim outlives its process (bun test fires no exit event), so a dead process's claim is taken over. */
function claimPort(port: number): boolean {
  const claim = join(PORT_CLAIMS, String(port));
  try {
    writeFileSync(claim, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    try {
      process.kill(Number(readFileSync(claim, "utf8")), 0);
      return false;
    } catch {
      writeFileSync(claim, String(process.pid));
      return true;
    }
  }
}

/** Whether nothing listens on `port`. Each address is asked for: macOS lets a server on every address share the port of one on 127.0.0.1, which then takes the traffic. */
function isFree(port: number): boolean {
  for (const hostname of ["127.0.0.1", "::1", undefined])
    try {
      serve({ port, hostname, fetch: () => new Response() }).stop(true);
    } catch (error) {
      // A machine without IPv6 has no ::1 to share.
      if ((error as { code?: string }).code !== "EADDRNOTAVAIL") return false;
    }
  return true;
}

/**
 * A port nothing listens on now, for a child process to listen on later. Until
 * it does, the port is only free, so this one is kept from everything else:
 * it is below the ephemeral range, where no server on port 0 is given it, and
 * it is claimed by a file that test processes running in parallel see. Else a
 * child listening on 127.0.0.1 takes the traffic of a server another process
 * was given on port 0, as Bun's servers listen on every address.
 */
export function freePort(): number {
  mkdirSync(PORT_CLAIMS, { recursive: true });
  for (;;) {
    // Linux hands out 32768 and up for port 0, macOS 49152 and up.
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    // Something outside the tests can listen there: keep the claim, try another.
    if (claimPort(port) && isFree(port)) return port;
  }
}

/**
 * Gives a server that asks for port 0 on every address a `freePort` instead.
 * macOS hands such a server a port that another program already has on
 * 127.0.0.1 or ::1, and a test's request then reaches that program.
 */
export function serveOnFreePorts(): void {
  Bun.serve = ((options: Bun.Serve.Options<unknown>) =>
    serve(
      "port" in options && options.port === 0 && !options.hostname
        ? { ...options, port: freePort() }
        : options,
    )) as typeof Bun.serve;
}
