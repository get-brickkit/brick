/*
 * The app's OpenAPI documents. The args are the documents' revision, which
 * changes each time the app starts, so a restart loads them again and the old
 * revision's answer stays cached under its own args.
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ROUTES } from "../../src/dashboard-protocol";
import { ApiError, DashboardApi } from "../api";
import { ApiDocumentsCodec } from "../components/api-schema";

export class OpenApiDocuments extends Query.Service<OpenApiDocuments>()(
  "dashboard/OpenApiDocuments",
  {
    args: { revision: Schema.Number },
    success: ApiDocumentsCodec,
    error: ApiError,
    // One revision's documents never change; a restart asks for the next.
    staleTime: "1 hour",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return () =>
        api.openapi.pipe(
          Effect.flatMap((documents) =>
            Schema.decodeUnknownEffect(ApiDocumentsCodec)(documents).pipe(
              Effect.mapError(
                (error) =>
                  new ApiError({
                    url: ROUTES.openapi.path,
                    message: error.message,
                  }),
              ),
            ),
          ),
        );
    }),
  );
}
