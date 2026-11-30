/*
 * Try it: the parameters and body of the open operation as fields, the code
 * samples for what they hold, and a Send button that goes through the
 * dashboard's `/api/proxy` (the app is another origin). The response shows
 * below, with the app's trace of the request when the response names one.
 * A new operation mounts a fresh one (the parent keys it), so each starts
 * from its own examples.
 */
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { DashboardApi, ProxyRequest, ProxyResponse } from "../api";
import { Button, Input, Panel } from "../ui";
import { statusColor } from "./api-detail";
import {
  buildRequest,
  curlSample,
  exampleText,
  fetchSample,
  fieldKey,
  prettyBody,
  type RequestDraft,
} from "./api-samples";
import { OperationDetailSchema, type OperationDetail } from "./api-schema";
import { ApiTrace } from "./api-trace";
import { CodeBlock } from "./api-detail";

export const ApiPlaygroundMessage = UiSchema.TaggedEnum({
  UpdatedServer: { server: Schema.Number },
  UpdatedParameter: { key: Schema.String, value: Schema.String },
  UpdatedContentType: { contentType: Schema.String },
  UpdatedBody: { body: Schema.String },
  ClickedSend: {},
  SucceededSendApiRequest: { response: ProxyResponse },
  FailedSendApiRequest: { reason: Schema.String },
});

/** Send the request through the dashboard to the app; its answer, whatever the status, is the result. */
export class SendApiRequest extends Command.Service<SendApiRequest>()(
  "dashboard/SendApiRequest",
  { args: ProxyRequest, success: ApiPlaygroundMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return (request) =>
        api.proxy(request).pipe(
          Effect.match({
            onSuccess: (response) =>
              ApiPlaygroundMessage.SucceededSendApiRequest({ response }),
            onFailure: (error) =>
              ApiPlaygroundMessage.FailedSendApiRequest({
                reason: error.message,
              }),
          }),
        );
    }),
  );
}

const ApiPlaygroundModel = Schema.Struct({
  /** Which of the operation's servers to call. */
  server: Schema.Number,
  /** What was typed into each parameter, by `fieldKey`. */
  values: Schema.Record(Schema.String, Schema.String),
  contentType: Schema.String,
  body: Schema.String,
  sending: Schema.Boolean,
  response: Schema.NullOr(ProxyResponse),
  error: Schema.NullOr(Schema.String),
});
type ApiPlaygroundModel = typeof ApiPlaygroundModel.Type;

const draftOf = (
  operation: OperationDetail,
  model: ApiPlaygroundModel,
): RequestDraft => ({
  method: operation.method,
  server: operation.servers[model.server]?.url ?? "",
  path: operation.path,
  parameters: operation.parameters,
  values: model.values,
  contentType: operation.requestBody ? model.contentType : undefined,
  body: operation.requestBody ? model.body : "",
});

const bodyOf = (operation: OperationDetail, contentType: string): string => {
  const media = operation.requestBody?.content.find(
    (item) => item.contentType === contentType,
  );
  return media ? exampleText(media.contentType, media.example) : "";
};

export const ApiPlaygroundNoDeps = Html.component({
  name: "ApiPlayground",
  props: Schema.Struct({ operation: OperationDetailSchema }),
  model: ApiPlaygroundModel,
  message: ApiPlaygroundMessage,
  restore: false,
}).make({
  init: ($) => {
    const operation = $.props.operation;
    const contentType = operation.requestBody?.content[0]?.contentType ?? "";
    return {
      server: 0,
      values: Object.fromEntries(
        operation.parameters.map((parameter) => [
          fieldKey(parameter),
          parameter.example,
        ]),
      ),
      contentType,
      body: bodyOf(operation, contentType),
      sending: false,
      response: null,
      error: null,
    };
  },
  update: ($, message) =>
    ApiPlaygroundMessage.match(message, {
      UpdatedServer: ({ server }) => $.evolve({ server }),
      UpdatedParameter: ({ key, value }) =>
        $.evolve({ values: (values) => ({ ...values, [key]: value }) }),
      UpdatedContentType: ({ contentType }) =>
        $.evolve({ contentType, body: bodyOf($.props.operation, contentType) }),
      UpdatedBody: ({ body }) => $.evolve({ body }),
      ClickedSend: () =>
        $.model.sending
          ? $.model
          : $.evolve({ sending: true, response: null, error: null }).run(
              SendApiRequest.make(
                buildRequest(draftOf($.props.operation, $.model)),
              ),
            ),
      SucceededSendApiRequest: ({ response }) =>
        $.evolve({ sending: false, response, error: null }),
      FailedSendApiRequest: ({ reason }) =>
        $.evolve({ sending: false, response: null, error: reason }),
    }),
  view: (h, model) => {
    const operation = h.props.operation;
    const request = buildRequest(draftOf(operation, model));
    const label = "flex flex-col gap-1 text-xs";
    const response = model.response;
    const traceId = response?.headers.find(
      (header) => header.name === "x-trace-id",
    )?.value;

    return Panel(h).children(
      // Not `PanelTitle`: its `View.Input<M, unknown>` parameter leaks an `unknown` requirement into the component.
      h.div.class("border-b px-4 py-3 text-sm font-medium").children("Try it"),
      h.div.class("flex flex-col gap-3 p-4").children(
        operation.servers.length > 1
          ? h.label.class(label).children(
              h.span.class("text-muted-foreground").children("Server"),
              h.select
                .class(
                  "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30",
                )
                .value(String(model.server))
                .on("change", ({ value }) =>
                  ApiPlaygroundMessage.UpdatedServer({ server: Number(value) }),
                )
                .children(
                  operation.servers.map((server, index) =>
                    h.option
                      .key(String(index))
                      .attr("value", String(index))
                      .children(server.url),
                  ),
                ),
            )
          : null,
        operation.parameters.map((parameter) =>
          h.label
            .key(fieldKey(parameter))
            .class(label)
            .children(
              h.span
                .class("flex items-baseline gap-1.5 text-muted-foreground")
                .children(
                  h.span
                    .class("font-mono text-[0.8125rem] text-foreground")
                    .children(parameter.name),
                  parameter.location,
                  parameter.required
                    ? h.span.class("text-destructive").children("required")
                    : null,
                ),
              Input(h)
                .value(model.values[fieldKey(parameter)] ?? "")
                .attr("placeholder", parameter.schema.type)
                .attr("spellcheck", "false")
                .on("input", ({ value }) =>
                  ApiPlaygroundMessage.UpdatedParameter({
                    key: fieldKey(parameter),
                    value,
                  }),
                ),
            ),
        ),
        operation.requestBody === undefined
          ? null
          : h.div.class("flex flex-col gap-3").children(
              operation.requestBody.content.length > 1
                ? h.label.class(label).children(
                    h.span
                      .class("text-muted-foreground")
                      .children("Content type"),
                    h.select
                      .class(
                        "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30",
                      )
                      .value(model.contentType)
                      .on("change", ({ value }) =>
                        ApiPlaygroundMessage.UpdatedContentType({
                          contentType: value,
                        }),
                      )
                      .children(
                        operation.requestBody.content.map((media) =>
                          h.option
                            .key(media.contentType)
                            .attr("value", media.contentType)
                            .children(media.contentType),
                        ),
                      ),
                  )
                : null,
              h.label.class(label).children(
                h.span.class("text-muted-foreground").children("Body"),
                h.textarea
                  .class(
                    "min-h-32 w-full rounded-lg border border-input bg-transparent px-2.5 py-1.5 font-mono text-xs leading-[18px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30",
                  )
                  .attr("rows", "8")
                  .attr("spellcheck", "false")
                  .value(model.body)
                  .on("input", ({ value }) =>
                    ApiPlaygroundMessage.UpdatedBody({ body: value }),
                  ),
              ),
            ),
        h.div.class("flex items-center gap-3").children(
          Button(h)
            .disabled(model.sending)
            .on("click", ApiPlaygroundMessage.ClickedSend())
            .children(model.sending ? "Sending…" : "Send request"),
          h.span
            .class(
              "min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground",
            )
            .attr("title", request.url)
            .children(`${request.method} ${request.url}`),
        ),
        h.div
          .class("flex flex-col gap-1")
          .children(
            h.div.class("text-xs text-muted-foreground").children("curl"),
            CodeBlock(h, curlSample(request)),
          ),
        h.div
          .class("flex flex-col gap-1")
          .children(
            h.div.class("text-xs text-muted-foreground").children("JavaScript"),
            CodeBlock(h, fetchSample(request)),
          ),
      ),
      model.error === null
        ? null
        : h.p
            .attr("role", "alert")
            .class("border-t px-4 py-3 text-sm text-destructive")
            .children(`The request failed: ${model.error}`),
      response === null
        ? null
        : h.div
            .class("flex flex-col gap-3 border-t p-4")
            .children(
              h.div
                .class("flex items-baseline gap-3 text-sm")
                .children(
                  h.span
                    .class(
                      "font-mono font-semibold",
                      statusColor(String(response.status)),
                    )
                    .children(String(response.status)),
                  h.span
                    .class("text-xs text-muted-foreground")
                    .children(
                      `${Math.round(response.durationMs)} ms · ${response.body.length} characters`,
                    ),
                ),
              response.headers.length === 0
                ? null
                : h.details.children(
                    h.summary
                      .class("cursor-pointer text-xs text-muted-foreground")
                      .children(`Headers (${response.headers.length})`),
                    h.pre
                      .class(
                        "mt-2 max-h-48 overflow-auto font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
                      )
                      .children(
                        response.headers
                          .map((header) => `${header.name}: ${header.value}`)
                          .join("\n"),
                      ),
                  ),
              response.body === ""
                ? h.p
                    .class("text-xs text-muted-foreground")
                    .children("The response has no body.")
                : CodeBlock(h, prettyBody(response.body)),
            ),
      traceId === undefined
        ? null
        : ApiTrace(h, { key: traceId, props: { traceId } }),
    );
  },
});

/** Try it with the command it runs provided. */
export const ApiPlayground = ApiPlaygroundNoDeps.pipe(
  Component.provide(SendApiRequest.layer),
);
