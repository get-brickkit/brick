import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PORT_CLAIMS } from "../../core/test/ports";
import { freePort } from "./helpers";

it("gives distinct ports below the ephemeral range, each claimed by this process", () => {
  const ports = Array.from({ length: 20 }, freePort);
  expect(new Set(ports).size).toBe(ports.length);
  for (const port of ports) {
    expect(port).toBeGreaterThanOrEqual(20_000);
    expect(port).toBeLessThan(32_000);
    const claim = join(PORT_CLAIMS, String(port));
    expect(readFileSync(claim, "utf8")).toBe(String(process.pid));
  }
});
