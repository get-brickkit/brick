import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeS3 } from "./fake-s3";

const node = Bun.which("node");
if (!node) {
  const reason = "node-files: skipped, there is no node on the PATH";
  if (process.env.CI) throw new Error(`${reason} (CI must provide it)`);
  console.warn(`[skip] ${reason}`);
}

describe.skipIf(!node)("file storage on Node", () => {
  it("stores, streams, reads, links and deletes, on S3 and on disk, and behind app.fetch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brick-node-files-"));
    const s3 = fakeS3();
    const slow = fakeS3(undefined, undefined, 60_000);
    const failing = fakeS3(undefined, 2);
    try {
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "fixtures/node-files.ts")],
        outdir: dir,
        naming: "script.mjs",
        target: "node",
        define: { "process.env.NODE_ENV": '"test"' },
        // The SQLite driver, which an app on Node leaves out.
        external: ["@effect/sql-sqlite-bun", "drizzle-orm/effect-sqlite-bun"],
      });
      expect(built.success).toBe(true);
      const ran = Bun.spawn(
        [
          node!,
          join(dir, "script.mjs"),
          s3.endpoint,
          slow.endpoint,
          failing.endpoint,
          join(dir, "store"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [out, errors] = await Promise.all([
        new Response(ran.stdout).text(),
        new Response(ran.stderr).text(),
      ]);
      expect(errors).toBe("");
      expect(out.trim()).toEndWith("done");

      expect(s3.requests[0]).toEqual({
        method: "PUT",
        path: "/crm-uploads/files/acme%2520corp/docs/a%20b%2Bc%20%E6%97%A5%E6%9C%AC.txt",
      });
      // The whole body, then the stream that failed after its first part, and the one over maxBytes.
      expect(s3.uploads).toMatchObject({
        started: 3,
        completed: 1,
        aborted: 2,
        open: new Set(),
      });
      // Interrupted while S3 held a part, and failed on a part: both aborted before the effect ended.
      expect(slow.uploads).toMatchObject({ completed: 0, aborted: 1 });
      expect(failing.uploads).toMatchObject({ completed: 0, aborted: 1 });
    } finally {
      for (const fake of [s3, slow, failing]) fake.server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
