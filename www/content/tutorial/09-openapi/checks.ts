import { check, checks, expect, type Api } from "@/tutorial/checks";

interface Operation {
  description?: string;
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
}
interface Schema {
  type?: string;
  items?: Schema;
  properties?: Record<string, Schema & { description?: string }>;
}
interface Document {
  info: { title: string; description?: string };
  paths: Record<string, { get?: Operation }>;
}

const document = async (api: Api) =>
  (await api.get("/openapi.json")).body as Document;

export default checks([
  check("The document has your own title", async (api) => {
    const { info } = await document(api);
    expect(info.title === "Brick API" || info.title === "").toBe(
      false,
      "The title is still the default. Set title in Brick.App({ ... }).",
    );
  }),
  check("The document has a description", async (api) => {
    const { info } = await document(api);
    expect(Boolean(info.description?.trim())).toBe(
      true,
      "Set description in Brick.App({ ... }).",
    );
  }),
  check("The feed action has a description", async (api) => {
    const operation = (await document(api)).paths["/api/notes/feed"]?.get;
    expect(operation !== undefined).toBe(
      true,
      "GET /api/notes/feed is missing from the document.",
    );
    expect(operation?.description?.startsWith("Execute action") ?? true).toBe(
      false,
      "Add a description to the feed action.",
    );
  }),
  check("The feed answer has a schema that names message", async (api) => {
    const operation = (await document(api)).paths["/api/notes/feed"]?.get;
    const schema =
      operation?.responses?.["200"]?.content?.["application/json"]?.schema;
    expect(schema?.type).toBe(
      "array",
      "Give the action an output schema: an array of objects.",
    );
    expect(schema?.items?.properties?.message?.description).toBe(
      "What happened.",
      'Describe message with Schema.String.annotate({ description: "What happened." }).',
    );
  }),
]);
