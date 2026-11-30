import { describe, expect, it } from "bun:test";
import { Story } from "@effect/ui/testing";
import { Effect } from "effect";
import {
  ApiPlaygroundMessage,
  ApiPlaygroundNoDeps,
  SendApiRequest,
} from "../dashboard/components/api-playground";
import { operationDetail } from "../dashboard/components/api-schema";

const document = {
  servers: [{ url: "http://localhost:4000" }],
  paths: {
    "/pages/{id}": {
      post: {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            example: "home",
          },
          { name: "draft", in: "query", schema: { type: "boolean" } },
        ],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { title: { type: "string" } },
              },
            },
            "text/plain": { example: "hello" },
          },
        },
        responses: {},
      },
    },
  },
};
const operation = operationDetail(document, {
  method: "post",
  path: "/pages/{id}",
  title: "Save",
})!;
const response = {
  status: 200,
  headers: [{ name: "x-trace-id", value: "abc" }],
  body: "{}",
  durationMs: 4,
};

const run = (test: (s: Story.Story<typeof ApiPlaygroundNoDeps>) => void) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        test((yield* Story.make(ApiPlaygroundNoDeps, { operation })) as never);
      }),
    ),
  );

describe("ApiPlayground", () => {
  it("starts from the examples and sends what the fields hold", () =>
    run((s) => {
      expect(s.model.values).toEqual({ "path:id": "home", "query:draft": "" });
      expect(s.model.body).toBe('{\n  "title": "string"\n}');
      s.send(
        ApiPlaygroundMessage.UpdatedParameter({
          key: "query:draft",
          value: "true",
        }),
      );
      s.send(ApiPlaygroundMessage.ClickedSend()).expectExact(SendApiRequest);
      expect(s.model.sending).toBe(true);
      expect(s.pending[0]?.command.args).toEqual({
        method: "POST",
        url: "http://localhost:4000/pages/home?draft=true",
        headers: { "content-type": "application/json" },
        body: '{\n  "title": "string"\n}',
      });
      s.resolve(
        SendApiRequest,
        ApiPlaygroundMessage.SucceededSendApiRequest({ response }),
      );
      expect(s.model).toMatchObject({ sending: false, response, error: null });
    }));

  it("does not send twice while one is out, and shows a failure", () =>
    run((s) => {
      s.send(ApiPlaygroundMessage.ClickedSend()).expectExact(SendApiRequest);
      s.send(ApiPlaygroundMessage.ClickedSend());
      expect(s.pending.length).toBe(1);
      s.resolve(
        SendApiRequest,
        ApiPlaygroundMessage.FailedSendApiRequest({
          reason: "Could not reach the app.",
        }),
      );
      expect(s.model).toMatchObject({
        sending: false,
        response: null,
        error: "Could not reach the app.",
      });
    }));

  it("swaps the body when the content type changes", () =>
    run((s) => {
      s.send(
        ApiPlaygroundMessage.UpdatedContentType({ contentType: "text/plain" }),
      );
      expect(s.model.body).toBe("hello");
    }));
});
