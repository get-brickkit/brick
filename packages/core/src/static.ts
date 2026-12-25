import { open, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

/** A folder of files that the app serves, such as a built front end. */
export interface StaticOptions {
  /**
   * The folder, such as `"./web/dist"`, from the working folder of the process.
   * Every file under it is public, except one whose name, or a folder of whose
   * path, starts with a dot. `brick build` does not copy it: ship it beside the
   * server.
   */
  dir: string;
  /**
   * Answer `index.html` for a page that is not a file, so the router of a
   * single-page app handles it. Only a browser's navigation gets it: a missing
   * script or image, and any path under the app's `prefix`, still answers 404.
   * Default false.
   */
  spa?: boolean;
  /**
   * The folder in `dir` where the bundler writes files with a hash of their
   * content in the name, such as Vite's `"assets"`. Browsers keep those for a
   * year without asking again, so a file there must never change under the same
   * name. Everything else, and any HTML, is checked with the server on each use.
   */
  immutable?: string;
}

const ENCODINGS = [
  ["br", ".br"],
  ["gzip", ".gz"],
] as const;

/** The path in the folder that a URL names, or `undefined` for one that is never served: a dotfile, `..`, or bytes no file name should have. */
const pathOf = (pathname: string): string | undefined => {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  // Split after decoding, so an encoded `..` or `/.env` is seen too.
  const parts = path.split("/").filter(Boolean);
  return /[\0\\]/.test(path) || parts.some((part) => part.startsWith("."))
    ? undefined
    : parts.join("/");
};

const MISSING = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "ELOOP"]);

/** What `path` is in the folder. `undefined` when nothing is there, or when a symbolic link leads out of the folder. */
const lookUp = async (dir: string, path: string) => {
  try {
    const root = await realpath(dir);
    const real = await realpath(join(root, path));
    if (
      real !== root &&
      !real.startsWith(root.endsWith(sep) ? root : root + sep)
    )
      return undefined;
    const info = await stat(real);
    // One that cannot be read fails here, and not once its answer has begun.
    if (info.isFile()) await (await open(real)).close();
    return { real, info };
  } catch (error) {
    if (MISSING.has((error as NodeJS.ErrnoException).code ?? ""))
      return undefined;
    throw error;
  }
};

/** Whether `path` is `folder` or in it, compared as the router compares paths. */
const isUnder = (path: string, folder: string) =>
  `${path}/`.toLowerCase().startsWith(`${folder}/`.toLowerCase());

const accepts = (request: Request, encoding: string) =>
  (request.headers.get("accept-encoding") ?? "").split(",").some((entry) => {
    const [name, ...params] = entry.split(";").map((part) => part.trim());
    return (
      name!.toLowerCase() === encoding &&
      !params.some((param) => /^q=0(\.0*)?$/i.test(param))
    );
  });

/** Whether a browser asked for a page to show, not for a script, an image or data. */
const isNavigation = ({ headers }: Request) =>
  Boolean(headers.get("accept")?.includes("text/html")) &&
  (headers.get("sec-fetch-mode") ?? "navigate") === "navigate";

const matches = (header: string | null, etag: string) =>
  header !== null &&
  (header.trim() === "*" ||
    header
      .split(",")
      .some((tag) => tag.trim().replace(/^W\//, "") === etag.slice(2)));

/**
 * Answers a GET or HEAD request from the folder, or `undefined` when it has no
 * file for it. `prefix` is where the app's actions are, and `url` is the path of
 * the request as the app's router reads it: a host may have taken its own prefix off.
 */
export function staticFiles(options: StaticOptions, prefix: string) {
  if (typeof options.dir !== "string" || options.dir === "")
    throw new Error('Brick: static needs a folder: static: { dir: "./dist" }.');
  const dir = resolve(options.dir);
  // The lookbehind lets a run of slashes be tried once, not from each slash in it.
  const trim = (path: string) =>
    path.replace(/^\/+/, "").replace(/(?<!\/)\/+$/, "");
  const api = trim(prefix);
  const hashed = trim(options.immutable ?? "");

  /** The file at `path`, or the `index.html` of the folder there. */
  const fileAt = async (path: string) => {
    let found = await lookUp(dir, path);
    const isFolder = found?.info.isDirectory();
    if (isFolder) {
      path = join(path, "index.html");
      found = await lookUp(dir, path);
    }
    return found?.info.isFile() ? { ...found, path, isFolder } : undefined;
  };

  return async (
    request: Request,
    url: string,
  ): Promise<Response | undefined> => {
    const path = pathOf(new URL(`http://x${url}`).pathname);
    if (path === undefined) return undefined;
    let file = await fileAt(path);
    const { pathname, search } = new URL(request.url);
    // The page's relative links start at its folder. The location is relative too, so it keeps the host and what comes before the path.
    if (file?.isFolder && !pathname.endsWith("/"))
      return new Response(null, {
        status: 302,
        headers: { location: `./${pathname.split("/").pop()}/${search}` },
      });
    if (
      !file &&
      options.spa &&
      isNavigation(request) &&
      ![api, hashed].some((folder) => folder && isUnder(path, folder))
    )
      file = await fileAt("index.html");
    if (!file) return undefined;

    const { type } = Bun.file(file.path);
    let sent: Pick<typeof file, "real" | "info"> = file;
    let encoding: string | undefined;
    for (const [name, extension] of ENCODINGS) {
      if (!accepts(request, name)) continue;
      const compressed = await lookUp(dir, file.path + extension);
      if (!compressed?.info.isFile()) continue;
      sent = compressed;
      encoding = name;
      break;
    }
    const { size, ctimeMs } = sent.info;
    // The change time, which no build tool can set: with a fixed modification time, as in a reproducible image, a new index.html of the same size would look unchanged.
    const etag = `W/"${size.toString(36)}-${ctimeMs.toString(36)}${encoding ? `-${encoding}` : ""}"`;
    const headers: Record<string, string> = {
      etag,
      vary: "Accept-Encoding",
      "cache-control":
        hashed && isUnder(file.path, hashed) && !type.startsWith("text/html")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
    };
    if (matches(request.headers.get("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    Object.assign(headers, {
      "content-type": type,
      "content-length": String(size),
      "x-content-type-options": "nosniff",
      ...(encoding && { "content-encoding": encoding }),
    });
    return new Response(
      request.method === "HEAD" ? null : Bun.file(sent.real).stream(),
      { headers },
    );
  };
}
