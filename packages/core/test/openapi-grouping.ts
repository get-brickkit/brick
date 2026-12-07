/** What of a document groups its routes: the tags, and each operation's tags and resource. */
export const grouping = (document: any) => ({
  tags: document.tags.map((tag: any) => [tag.name, tag.description]),
  operations: Object.fromEntries(
    Object.entries(document.paths).flatMap(([path, methods]: [string, any]) =>
      Object.entries(methods).map(([method, operation]: [string, any]) => [
        `${method} ${path}`,
        { tags: operation.tags, resource: operation["x-brick-resource"] },
      ]),
    ),
  ),
});
