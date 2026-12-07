// Builds the examples catalog data at build time.
//
// For every `examples/*/brick.example.json` this writes
//   src/generated/examples/<slug>.json  metadata + architecture (eagerly bundled)
//   public/examples/<slug>/<image>      the optional `image` of the example
// The architecture comes from loading the example's entry in a subprocess, the
// same data `brick info` prints, so the site never runs example code at request time.
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wwwRoot = resolve(here, "..");
const repoRoot = resolve(wwwRoot, "..");
const examplesDir = join(repoRoot, "examples");
const outDir = join(wwwRoot, "src/generated");
const imageDir = join(wwwRoot, "public/examples");

interface ExampleMeta {
  title: string;
  description: string;
  tags?: string[];
  features?: string[];
  stack?: string[];
  howItWorks?: string[];
  customize?: { file: string; change: string }[];
  docs?: { title: string; href: string }[];
  entry: string;
  /** A path inside the example folder. */
  image?: string;
  order?: number;
}

function loadArchitecture(dir: string, entry: string) {
  const result = Bun.spawnSync(
    ["bun", join(here, "example-architecture.ts"), entry],
    {
      cwd: dir,
      // The probe only reads the architecture, so examples must not need
      // production-only secrets here: they validate env strictly when
      // NODE_ENV is production.
      env: { ...process.env, NODE_ENV: "development" },
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(`${dir}: ${entry} failed\n${result.stderr.toString()}`);
  }
  // Examples may log on import; the JSON document is the last line.
  const lines = result.stdout.toString().trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!);
}

// The probe loads the built workspace packages (package exports point at dist).
if (!existsSync(join(repoRoot, "packages/core/dist/index.js"))) {
  console.log("[examples] building workspace packages");
  const build = Bun.spawnSync(["bun", "run", "build"], {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) throw new Error("workspace build failed");
}

await rm(outDir, { recursive: true, force: true });
await mkdir(join(outDir, "examples"), { recursive: true });
await rm(imageDir, { recursive: true, force: true });

async function processExample(slug: string) {
  const dir = join(examplesDir, slug);
  const metaPath = join(dir, "brick.example.json");
  if (!existsSync(metaPath)) return false;
  const meta: ExampleMeta = JSON.parse(await readFile(metaPath, "utf8"));
  for (const key of ["title", "description", "entry"] as const) {
    if (!meta[key]) throw new Error(`${metaPath}: "${key}" is required`);
  }
  const architecture = loadArchitecture(dir, meta.entry);
  const customize = meta.customize ?? [];
  for (const { file } of customize) {
    if (!existsSync(join(dir, file)))
      throw new Error(`${metaPath}: customize file "${file}" does not exist`);
  }
  let image: string | undefined;
  if (meta.image) {
    if (!existsSync(join(dir, meta.image)))
      throw new Error(`${metaPath}: image "${meta.image}" does not exist`);
    await mkdir(join(imageDir, slug), { recursive: true });
    await copyFile(
      join(dir, meta.image),
      join(imageDir, slug, basename(meta.image)),
    );
    image = `/examples/${slug}/${basename(meta.image)}`;
  }
  await writeFile(
    join(outDir, "examples", `${slug}.json`),
    JSON.stringify({
      slug,
      ...meta,
      tags: meta.tags ?? [],
      features: meta.features ?? [],
      stack: meta.stack ?? [],
      howItWorks: meta.howItWorks ?? [],
      customize,
      docs: meta.docs ?? [],
      image,
      architecture,
    }),
  );
  console.log(`[examples] ${slug}`);
  return true;
}

const slugs = existsSync(examplesDir)
  ? (await readdir(examplesDir)).sort((a, b) => a.localeCompare(b))
  : [];
const processed = await Promise.all(slugs.map((slug) => processExample(slug)));
if (!processed.some(Boolean)) console.log("[examples] no examples yet");
