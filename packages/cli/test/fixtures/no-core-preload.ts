import { plugin } from "bun";

// Preloaded into a CLI process to stand for an app tree that has no
// `@brickkit/core` it can load: drizzle-orm 1.0 has no `relations`, which
// core's entry imports. `@brickkit/core/client` stays: it is plain code, and
// the CLI bundles it.
plugin({
  name: "no-core",
  setup(build) {
    build.onResolve(
      {
        filter:
          /^@brickkit\/(core|crud|core\/(pg|workflow|testing|tanstack-query))$/,
      },
      ({ path, importer }) => {
        throw new Error(
          `${path} was loaded for an Effect app (imported by ${importer}).`,
        );
      },
    );
  },
});
