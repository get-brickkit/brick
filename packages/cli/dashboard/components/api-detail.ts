/*
 * The open operation as the page reads it: title, parameters, request body
 * and responses, as stateless view helpers over `operationDetail`'s output.
 * What the reader can change (Try it) is `api-playground.ts`.
 */
import type { Html } from "@effect/ui/html";
import type { ApiMethod } from "../api-operations";
import { Markdown } from "../markdown";
import { Badge, Empty } from "../ui";
import { exampleText } from "./api-samples";
import {
  flattenTree,
  type MediaInfo,
  type OperationDetail,
  type ParamInfo,
  type ResponseInfo,
  type SchemaNode,
} from "./api-schema";

export const METHOD_COLOR: Record<ApiMethod, string> = {
  get: "text-green-600 dark:text-green-400",
  post: "text-blue-600 dark:text-blue-400",
  put: "text-yellow-600 dark:text-yellow-400",
  patch: "text-orange-600 dark:text-orange-400",
  delete: "text-red-600 dark:text-red-400",
  head: "text-muted-foreground",
  options: "text-muted-foreground",
  trace: "text-muted-foreground",
};

export const CodeBlock = <M>(h: Html.H<M>, code: string) =>
  h.pre
    .class(
      "max-h-96 overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs leading-[18px] whitespace-pre",
    )
    .children(h.code(code));

const Section = <M>(h: Html.H<M>, title: string) =>
  h.section
    .class("flex flex-col gap-3")
    .children(h.h2.class("text-lg font-semibold").children(title));

const show = (value: unknown): string =>
  typeof value === "string"
    ? JSON.stringify(value)
    : (JSON.stringify(value) ?? String(value));

/** What a field's line says besides its name and type: values it may take, its default, limits. */
const facts = (node: SchemaNode): string[] => [
  ...(node.enumValues
    ? [`one of ${node.enumValues.map(show).join(", ")}`]
    : []),
  ...(node.defaultValue !== undefined
    ? [`default ${show(node.defaultValue)}`]
    : []),
  ...node.constraints,
  ...(node.example !== undefined ? [`example ${show(node.example)}`] : []),
];

/** A schema as indented rows, one per property or alternative. */
export const SchemaRows = <M>(h: Html.H<M>, root: SchemaNode) =>
  h.div.class("flex flex-col rounded-lg border px-3").children(
    flattenTree(root).map(({ node, depth }, index) =>
      h.div
        .key(String(index))
        .class("flex flex-col gap-0.5 border-t py-2 first:border-t-0")
        .style({ paddingLeft: `${depth * 16}px` })
        .children(
          h.div
            .class("flex flex-wrap items-baseline gap-x-2 gap-y-0.5")
            .children(
              node.name === undefined
                ? null
                : h.span
                    .class("font-mono text-[0.8125rem] font-medium")
                    .children(node.name),
              h.span
                .class("font-mono text-xs text-muted-foreground")
                .children(
                  [
                    node.type,
                    node.format,
                    node.nullable ? "nullable" : undefined,
                    node.circular ? "(recursive)" : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                ),
              node.ref === undefined || node.ref === node.type
                ? null
                : h.span
                    .class("text-xs text-muted-foreground")
                    .children(node.ref),
              node.required
                ? h.span.class("text-xs text-destructive").children("required")
                : null,
              node.deprecated
                ? Badge(h, "outline").children("deprecated")
                : null,
            ),
          node.description === undefined
            ? null
            : h.div
                .class("text-xs text-muted-foreground")
                .children(Markdown(h, node.description)),
          facts(node).length === 0
            ? null
            : h.p
                .class("text-xs text-muted-foreground [overflow-wrap:anywhere]")
                .children(facts(node).join(" · ")),
        ),
    ),
  );

export const OperationHeader = <M>(h: Html.H<M>, operation: OperationDetail) =>
  h.header
    .class("flex flex-col gap-2")
    .children(
      h.h1
        .class("flex items-center gap-2 text-2xl leading-8 font-semibold")
        .children(
          h.span
            .class(operation.deprecated ? "line-through" : "")
            .children(operation.title),
          operation.deprecated
            ? Badge(h, "outline").children("deprecated")
            : null,
        ),
      h.p
        .class(
          "flex flex-wrap items-center gap-2 font-mono text-sm [overflow-wrap:anywhere]",
        )
        .children(
          h.span
            .class("font-semibold uppercase", METHOD_COLOR[operation.method])
            .children(operation.method),
          h.span(operation.path),
        ),
      operation.description === undefined ||
        operation.description === operation.title
        ? null
        : h.div
            .class("text-sm text-muted-foreground")
            .children(Markdown(h, operation.description)),
    );

const LOCATION_LABEL = {
  path: "Path",
  query: "Query",
  header: "Header",
  cookie: "Cookie",
} as const;

const ParameterRow = <M>(h: Html.H<M>, parameter: ParamInfo) =>
  h.tr
    .key(`${parameter.location}:${parameter.name}`)
    .class("border-t align-top")
    .children(
      h.td
        .class("p-2 font-mono text-[0.8125rem]")
        .children(
          h.span
            .class(parameter.deprecated ? "line-through" : "")
            .children(parameter.name),
          parameter.required
            ? h.span
                .class("ml-1 font-sans text-xs text-destructive")
                .children("required")
            : null,
        ),
      h.td
        .class("p-2 text-xs text-muted-foreground")
        .children(LOCATION_LABEL[parameter.location]),
      h.td
        .class("p-2 font-mono text-xs text-muted-foreground")
        .children(
          [parameter.schema.type, parameter.schema.format]
            .filter(Boolean)
            .join(" · "),
        ),
      h.td
        .class("p-2 text-xs text-muted-foreground")
        .children(
          parameter.description === undefined
            ? null
            : Markdown(h, parameter.description),
          facts(parameter.schema).length === 0
            ? null
            : h.p
                .class("[overflow-wrap:anywhere]")
                .children(facts(parameter.schema).join(" · ")),
        ),
    );

export const ParametersSection = <M>(
  h: Html.H<M>,
  parameters: ReadonlyArray<ParamInfo>,
) =>
  parameters.length === 0
    ? null
    : Section(h, "Parameters").children(
        h.div
          .class("overflow-x-auto rounded-lg border")
          .children(
            h.table
              .class("w-full text-sm")
              .children(
                h.thead
                  .class("text-left text-xs text-muted-foreground")
                  .children(
                    h.tr.children(
                      h.th.class("p-2 font-medium").children("Name"),
                      h.th.class("p-2 font-medium").children("In"),
                      h.th.class("p-2 font-medium").children("Type"),
                      h.th.class("p-2 font-medium").children("Description"),
                    ),
                  ),
                h.tbody.children(
                  parameters.map((parameter) => ParameterRow(h, parameter)),
                ),
              ),
          ),
      );

const Media = <M>(h: Html.H<M>, media: MediaInfo) =>
  h.div
    .key(media.contentType)
    .class("flex flex-col gap-2")
    .children(
      h.div
        .class("font-mono text-xs text-muted-foreground")
        .children(media.contentType),
      media.schema === undefined ? null : SchemaRows(h, media.schema),
      media.example === undefined || media.example === null
        ? null
        : h.div
            .class("flex flex-col gap-1")
            .children(
              h.div.class("text-xs text-muted-foreground").children("Example"),
              CodeBlock(h, exampleText(media.contentType, media.example)),
            ),
    );

export const RequestBodySection = <M>(
  h: Html.H<M>,
  body: OperationDetail["requestBody"],
) =>
  body === undefined
    ? null
    : Section(h, "Request body").children(
        h.div
          .class("flex flex-col gap-1 text-xs text-muted-foreground")
          .children(
            body.required ? "Required" : "Optional",
            body.description === undefined
              ? null
              : Markdown(h, body.description),
          ),
        body.content.map((media) => Media(h, media)),
      );

export const statusColor = (status: string): string =>
  status.startsWith("2")
    ? "text-green-600 dark:text-green-400"
    : status.startsWith("3")
      ? "text-blue-600 dark:text-blue-400"
      : status.startsWith("4") || status.startsWith("5")
        ? "text-destructive"
        : "text-muted-foreground";

const ResponseBlock = <M>(h: Html.H<M>, response: ResponseInfo) =>
  h.div
    .key(response.status)
    .class("flex flex-col gap-3 rounded-lg border p-4")
    .children(
      h.div
        .class("flex items-baseline gap-2")
        .children(
          h.span
            .class(
              "font-mono text-sm font-semibold",
              statusColor(response.status),
            )
            .children(response.status),
          response.description === undefined
            ? null
            : h.div
                .class("min-w-0 text-sm text-muted-foreground")
                .children(Markdown(h, response.description)),
        ),
      response.content.map((media) => Media(h, media)),
    );

export const ResponsesSection = <M>(
  h: Html.H<M>,
  responses: ReadonlyArray<ResponseInfo>,
) =>
  Section(h, "Responses").children(
    responses.length === 0
      ? Empty(h, "No responses documented")
      : responses.map((response) => ResponseBlock(h, response)),
  );
