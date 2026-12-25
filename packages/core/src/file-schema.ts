import { Effect, Schema, SchemaAST, SchemaTransformation } from "effect";

/** What `UploadedFile` accepts. */
export interface FileOptions {
  /** The largest file accepted, in bytes. Also caps the request body before it is read. */
  maxSize?: number;
  /**
   * The content types accepted, such as `"application/pdf"` or `"image/*"`;
   * `"*\/*"` accepts any. Over HTTP, a file's type is the `Content-Type` of its part,
   * or the type of its file name's extension when the part has none. The client
   * sets both, so do not trust it.
   */
  accept?: readonly string[];
  description?: string;
}

/** The mark on a file schema, which the server and OpenAPI find it by. */
const MARK = "brickFile";
interface Mark {
  maxSize?: number | undefined;
  maxItems?: number | undefined;
  description?: string | undefined;
}

function accepts(accept: readonly string[] | undefined, type: string): boolean {
  if (!accept) return true;
  const given = type.split(";")[0]!.trim().toLowerCase();
  return accept.some((pattern) => {
    const wanted = pattern.toLowerCase();
    if (wanted === "*/*") return true;
    return wanted.endsWith("/*")
      ? given.startsWith(wanted.slice(0, -1)) &&
          given.length > wanted.length - 1
      : given === wanted;
  });
}

// A file is not a JSON or string value, so its codecs pass what they are given through; a form is decoded by `formDecoder`, which keeps the files apart.
// `format: "binary"` makes its JSON Schema a file, which the generated client types as `Blob`.
const passthrough = () =>
  Schema.link<unknown>()(
    Schema.String.annotate({ format: "binary" }),
    SchemaTransformation.passthrough() as never,
  );

function make(options: FileOptions, maxItems?: number) {
  const { maxSize, accept } = options;
  const limits = [
    maxSize !== undefined && `at most ${maxSize} bytes`,
    accept && `of type ${accept.join(", ")}`,
  ].filter(Boolean);
  return Schema.declare(
    (value): value is File =>
      value instanceof Blob &&
      !(value.size > (maxSize ?? Infinity)) &&
      accepts(accept, value.type),
    {
      expected: `a file${limits.length ? ` ${limits.join(" and ")}` : ""}`,
      ...(options.description && { description: options.description }),
      toCodecJson: passthrough,
      toCodecStringTree: passthrough,
      [MARK]: { maxSize, maxItems, description: options.description },
    },
  );
}

/**
 * A file from a `multipart/form-data` body: a `File` (a `Blob`), at most
 * `maxSize` bytes, of a type in `accept`.
 * A call to it over HTTP is read as multipart; OpenAPI describes the field as
 * binary. A tool cannot take one.
 *
 * @example
 * input: Schema.Struct({ file: UploadedFile({ maxSize: 5_000_000, accept: ["image/*"] }), folder: Schema.String })
 */
export function UploadedFile(options: FileOptions = {}): Schema.declare<File> {
  return make(options);
}

/** Several files under one form field: A lone file is read as a list of one. */
export function UploadedFiles(
  options: FileOptions & { minItems?: number; maxItems?: number } = {},
): Schema.$Array<Schema.declare<File>> {
  const { minItems, maxItems, ...file } = options;
  let files = Schema.Array(make(file, maxItems));
  if (minItems !== undefined) files = files.check(Schema.isMinLength(minItems));
  if (maxItems !== undefined) files = files.check(Schema.isMaxLength(maxItems));
  return files;
}

const markOf = (ast: SchemaAST.AST): Mark | undefined => {
  if (ast._tag === "Declaration")
    return ast.annotations?.[MARK] as Mark | undefined;
  if (ast._tag === "Union")
    for (const type of ast.types) {
      const mark = markOf(type);
      if (mark) return mark;
    }
  return undefined;
};

type Decode = (
  input: unknown,
  options?: SchemaAST.ParseOptions,
) => Effect.Effect<any, Schema.SchemaError>;

/**
 * Decodes the fields of a multipart form: strings are read as `toCodecStringTree`
 * reads a query string (numbers, lists, JSON), and files are kept as they are
 * and checked against their schemas.
 */
export function formDecoder(input: Schema.ConstraintCodec<any, any>): Decode {
  const stringly = (schema: Schema.ConstraintCodec<any, any>) =>
    Schema.decodeUnknownEffect(
      Schema.toCodecArrayFromSingle(Schema.toCodecStringTree(schema)),
    ) as Decode;
  const fields = fileFields(input);
  if (!fields.length) return stringly(input);
  const keys = new Map(fields.map((field) => [field.key, field]));
  const rest = stringly(
    Schema.Struct(
      Object.fromEntries(
        Object.entries((input as unknown as { fields: object }).fields).filter(
          ([key]) => !keys.has(key),
        ),
      ),
    ) as never,
  );
  const check = Schema.decodeUnknownEffect(Schema.toType(input)) as Decode;
  return (raw, options) => {
    const strings: Record<string, unknown> = {};
    const files: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw as object)) {
      const field = keys.get(key);
      if (!field) strings[key] = value;
      else files[key] = field.many && !Array.isArray(value) ? [value] : value;
    }
    return Effect.flatMap(rest(strings, options), (decoded) =>
      check({ ...decoded, ...files }, options),
    );
  };
}

/** The array a field is, however it is made optional. */
const arraysOf = (ast: SchemaAST.AST): SchemaAST.Arrays | undefined =>
  ast._tag === "Arrays"
    ? ast
    : ast._tag === "Union"
      ? ast.types.map(arraysOf).find(Boolean)
      : undefined;

/** A top-level field that holds a file, or a list of them. `maxBytes` is what the field can add to a body, when that is bounded. */
export interface FileField {
  readonly key: string;
  readonly many: boolean;
  readonly maxBytes: number | undefined;
  readonly description?: string | undefined;
}

/** The file fields of an input schema (a `Schema.Struct`): `UploadedFile` and `UploadedFiles` fields, optional or not. */
export function fileFields(schema: unknown): FileField[] {
  const fields = (
    schema as { fields?: Record<string, { ast: SchemaAST.AST }> } | null
  )?.fields;
  const found: FileField[] = [];
  for (const [key, { ast }] of Object.entries(fields ?? {})) {
    const array = arraysOf(ast);
    // A tuple has no rest element: it holds no files.
    const mark = array ? array.rest[0] && markOf(array.rest[0]) : markOf(ast);
    if (!mark) continue;
    const count = array ? mark.maxItems : 1;
    found.push({
      key,
      many: Boolean(array),
      maxBytes:
        mark.maxSize === undefined || count === undefined
          ? undefined
          : mark.maxSize * count,
      description: mark.description,
    });
  }
  return found;
}
