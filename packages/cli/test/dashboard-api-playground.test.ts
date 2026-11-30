import { beforeEach, describe, expect, it } from "bun:test";
import { Component } from "@effect/ui";
import { Story } from "@effect/ui/testing";
import { Effect } from "effect";
import {
  forgetDrafts,
  saveDraft,
  saveLanguage,
} from "../dashboard/components/api-drafts";
import {
  ApiPlaygroundMessage,
  ApiPlaygroundNoDeps,
  SaveApiDraft,
  SaveApiLanguage,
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

type PlaygroundStory = Story.Story<typeof ApiPlaygroundNoDeps>;

const run = (test: (s: PlaygroundStory) => void, storageKey = "test op") =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        test(
          (yield* Story.make(ApiPlaygroundNoDeps, {
            operation,
            storageKey,
          })) as never,
        );
      }),
    ),
  );

/** Settles the write an edit started, which has nothing to report. */
const saved = (s: PlaygroundStory) => s.resolve(SaveApiDraft, Component.noop);

describe("ApiPlayground", () => {
  beforeEach(forgetDrafts);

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
      saved(s);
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
      saved(s);
      expect(s.model.body).toBe("hello");
    }));

  it("asks for each edit to be kept under the operation", () =>
    run((s) => {
      s.send(
        ApiPlaygroundMessage.UpdatedParameter({ key: "path:id", value: "x" }),
      ).expectExact(SaveApiDraft);
      expect(s.pending[0]?.command.args).toEqual({
        operation: "test op",
        draft: {
          server: 0,
          values: { "path:id": "x", "query:draft": "" },
          contentType: "application/json",
          body: '{\n  "title": "string"\n}',
        },
      });
      saved(s);
    }));

  it("opens with what was kept for that operation, and examples for another", async () => {
    saveDraft("first", {
      server: 0,
      values: { "path:id": "x" },
      contentType: "application/json",
      body: '{"title":"mine"}',
    });
    await run((s) => {
      expect(s.model.values["path:id"]).toBe("x");
      expect(s.model.body).toBe('{"title":"mine"}');
    }, "first");
    await run((s) => {
      expect(s.model.values["path:id"]).toBe("home");
      expect(s.model.body).toBe('{\n  "title": "string"\n}');
    }, "second");
  });

  it("starts from the examples when what was saved no longer fits the operation", () => {
    saveDraft("stale", {
      server: 5,
      values: {},
      contentType: "application/xml",
      body: "<a/>",
    });
    return run((s) => {
      expect(s.model.server).toBe(0);
      expect(s.model.contentType).toBe("application/json");
      expect(s.model.body).toBe('{\n  "title": "string"\n}');
    }, "stale");
  });

  it("shows the sample in the language picked, and asks to remember it", async () => {
    await run((s) => {
      expect(s.model.language).toBe("js");
      s.send(ApiPlaygroundMessage.UpdatedLanguage({ language: "python" }))
        .expectExact(SaveApiLanguage)
        .resolve(SaveApiLanguage, Component.noop);
      expect(s.model.language).toBe("python");
    });
    saveLanguage("go");
    await run((s) => expect(s.model.language).toBe("go"));
  });
});
