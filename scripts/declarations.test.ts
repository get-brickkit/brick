import { expect, it } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
const core = join(root, "packages/core");

// A project with `declaration: true` writes the type of each value that it exports. A type that the built package keeps
// to itself cannot be written, such as a private `interface`, and the project fails with TS4023. Only the bundled
// declarations show it: in `src`, each file exports its own types.
it("lets a project emit declarations for all it makes with @brickkit/core", () => {
  if (!existsSync(join(core, "dist/index.d.ts")))
    throw new Error("Build @brickkit/core first: bun run build");
  // The temporary folder of macOS is behind a symlink, and tsc 7.1 reports TS2883 for a project that it opens through one.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "brick-declarations-")));
  try {
    // Copied, not linked: tsc then sees an installed package, not a source folder that it may import from.
    const installed = join(dir, "node_modules/@brickkit/core");
    for (const part of ["package.json", "dist"]) {
      cpSync(join(core, part), join(installed, part), { recursive: true });
      for (const name of [
        "files",
        "schedules",
        "sockets",
        "telemetry",
        "webhooks",
        "workflows",
      ])
        cpSync(
          join(root, "packages", name, part),
          join(installed, "..", name, part),
          { recursive: true },
        );
    }
    for (const dependency of [
      "effect",
      "drizzle-orm",
      "@effect/sql-pg",
      "@effect/sql-sqlite-bun",
    ]) {
      const link = join(dir, "node_modules", dependency);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(core, "node_modules", dependency), link);
    }
    cpSync(
      join(import.meta.dir, "fixtures/declarations.ts"),
      join(dir, "app.ts"),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: true,
          types: [],
          declaration: true,
          emitDeclarationOnly: true,
          outDir: "out",
          rootDir: ".",
        },
        files: ["app.ts"],
      }),
    );
    const tsc = Bun.spawnSync(
      [join(root, "node_modules/.bin/tsc"), "-p", dir],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(tsc.stdout.toString() + tsc.stderr.toString()).toBe("");
    expect(existsSync(join(dir, "out/app.d.ts"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
