import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Schema, SchemaAST } from "effect";
import * as SchemaAOTCompiler from "effect/schema/SchemaAOTCompiler";
import * as SchemaJITCompiler from "effect/schema/SchemaJITCompiler";
import type { GLOBAL_SYMBOL } from "./client/telemetry-names";

/** Puts the decoder that a module holds in place, for the schema it was written from. */
export type InstallDecoder = (asts: readonly SchemaAST.AST[]) => void;

/** What `brick build --compile` leaves for the app to fill while it loads, so the executable, which cannot make code from text, holds the decoders. */
export interface WantedDecoders {
  /** The code of each decoder, a module, by its hash. */
  readonly code: Map<string, string>;
  /** The file of this package that has `useDecoders`: the entry of the app may find another copy, or none. */
  host?: string;
}

// The name is written out, as in `telemetry.ts`.
const WANTED = Symbol.for(
  "brickkit.core.decoders.wanted" satisfies typeof GLOBAL_SYMBOL.decodersWanted,
);
const RUNTIME = "effect/schema/SchemaCompiler/runtime";
const fileOf = (specifier: string) =>
  fileURLToPath(import.meta.resolve(specifier));

let built: ReadonlyMap<string, InstallDecoder> | undefined;

/**
 * What the executable calls before it loads the app, with the decoders of its
 * build by their hash. A function and no global: for a function it finds on
 * `globalThis`, Bun's compiler keeps every API of Bun in the executable.
 */
export const useDecoders = (
  decoders: ReadonlyMap<string, InstallDecoder>,
): void => {
  built = decoders;
};

/** The code of the decoder for `ast`, and its hash. */
const codeOf = (ast: SchemaAST.AST) => {
  const code = SchemaAOTCompiler.compile([{ ast, operations: ["decode"] }]);
  return { code, hash: createHash("sha256").update(code).digest("hex") };
};

/**
 * Has Effect check `ast` with a function written for it, and not by walking it
 * for each value: both give the same values and issues. An executable has the
 * function when the build saw the same schema, which the hash tells: one that
 * reads a limit from the environment may differ. Elsewhere Effect writes it now,
 * or walks the schema where code cannot be made from text, as on Cloudflare: an
 * answer of 50 rows then takes twice the time, and no test notices.
 */
const prepare = (ast: SchemaAST.AST): void => {
  const install = built && built.get(codeOf(ast).hash);
  if (install) install([ast]);
  else SchemaJITCompiler.enable(ast);
};

/** Tells a running build which decoder the app will want. */
const want = (ast: SchemaAST.AST): void => {
  const wanted = (globalThis as Record<symbol, unknown>)[WANTED] as
    | WantedDecoders
    | undefined;
  if (!wanted) return;
  const { code, hash } = codeOf(ast);
  wanted.host ??= fileOf("@brickkit/core/host");
  // The path of the Effect that this package runs with, as the build writes the module elsewhere.
  wanted.code.set(
    hash,
    // A function, as `$` means something in a text to put in place.
    code.replace(`"${RUNTIME}"`, () => JSON.stringify(fileOf(RUNTIME))),
  );
};

const prepared = <Args extends unknown[], A>(
  ast: SchemaAST.AST,
  run: (...args: Args) => A,
): ((...args: Args) => A) => {
  // At the first call, so a schema that nothing uses costs nothing.
  let ready = false;
  return (...args) => {
    if (!ready) {
      ready = true;
      prepare(ast);
    }
    return run(...args);
  };
};

/** `Schema.decodeUnknownEffect`, with a function written for the schema. */
export const compiledDecoder = <S extends Schema.Top>(schema: S) =>
  prepared(schema.ast, Schema.decodeUnknownEffect(schema));

/** `compiledDecoder` for what arrives over HTTP, which an executable holds: each adds to its size. */
export const wireDecoder = <S extends Schema.Top>(schema: S) => {
  want(schema.ast);
  return compiledDecoder(schema);
};

/** `Schema.encodeUnknownEffect` for what HTTP answers, as `wireDecoder` reads. */
export const wireEncoder = <S extends Schema.Top>(schema: S) => {
  const ast = SchemaAST.flip(schema.ast);
  want(ast);
  return prepared(ast, Schema.encodeUnknownEffect(schema));
};
