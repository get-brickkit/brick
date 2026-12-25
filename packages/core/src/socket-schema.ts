import { Effect, Schema } from "effect";
import { omittingUndefined } from "./omit-undefined";
import { SOCKET_MAX_BYTES, byteLength, encodeFrame } from "./client/protocol";
import type { SocketSchemas } from "./socket-types";
import { withoutThrownText } from "./validation-issues";

/** The JSON codecs of a socket's events: payloads are decoded from and encoded to JSON, as an action's are on the wire. */
export function socketCodecs(schemas: SocketSchemas) {
  const codecs = new Map(
    Object.entries(schemas).map(([event, schema]) => {
      const json = Schema.toCodecJson(schema);
      return [
        event,
        {
          decode: Schema.decodeUnknownEffect(json),
          encode: Schema.encodeUnknownEffect(json),
        },
      ] as const;
    }),
  );
  return {
    /** The payload a client sent, decoded; fails when `event` is unknown or the payload is invalid. */
    decode: (event: string, data: unknown) => {
      const codec = codecs.get(event);
      return codec
        ? withoutThrownText(
            `the schema of socket event '${event}'`,
            codec.decode(data),
          ).pipe(Effect.mapError(() => undefined))
        : Effect.fail(undefined);
    },
    /**
     * The frame for an output message. Dies with an `Error` when the event is
     * unknown, the payload is invalid, or the frame is over the size limit.
     */
    frame: (event: string, data: unknown) => {
      const codec = codecs.get(event);
      const refuse = (message: string) => Effect.die(new Error(message));
      if (!codec) return refuse("Invalid socket output");
      return Effect.gen(function* () {
        const json = yield* withoutThrownText(
          `the schema of socket event '${event}'`,
          omittingUndefined(codec.encode)(data),
        ).pipe(Effect.catch(() => refuse("Invalid socket output")));
        const frame = encodeFrame(event, json);
        if (byteLength(frame) > SOCKET_MAX_BYTES)
          return yield* refuse("Socket output too large");
        return frame;
      });
    },
  };
}
