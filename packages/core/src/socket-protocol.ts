// The server half of the `brick.v1` socket wire contract; client/protocol.ts
// is the client half.

/** The subprotocol a Brick socket client offers and the server echoes. */
export const SOCKET_PROTOCOL = "brick.v1";
/** Offered beside `brick.v1` and chosen for a refused connection, so the client knows as it opens that only a close code follows. */
export const SOCKET_REFUSED_PROTOCOL = "brick.refused";
/** `brick.token.<token>`: a bearer token carried as a subprotocol, since browsers can't set headers on a WebSocket. */
export const SOCKET_TOKEN_PROTOCOL = "brick.token.";

/** Control messages, sent as frames whose event starts with `$`. */
export const SOCKET_CONTROL = {
  /** Client: `{room, since?}`. Server ack: `{room, ok, seq?}`. With `assigned: true` it is no ack: the server put the connection in a room with replay. */
  join: "$join",
  /** Client: `{room}`. Server ack: `{room}`. */
  leave: "$leave",
  /** Server: `{room, reason?}`, the client was removed from a room. */
  left: "$left",
  /** Server: `{room, seq}`, history was lost; resume from `seq`. */
  gap: "$gap",
  /** Server: `{event, ...WireError}`, a handler raised a declared error. */
  error: "$error",
} as const;

/** Event names starting with `$` are reserved for control messages. */
export const isControlEvent = (event: string) => event.startsWith("$");

export const SOCKET_CLOSE = {
  normal: 1000,
  /** The server is draining: a raw socket still open at the drain deadline. */
  goingAway: 1001,
  unsupportedData: 1003,
  invalidPayload: 1007,
  policy: 1008,
  tooLarge: 1009,
  serverError: 1011,
  tryAgainLater: 1013,
  /** The upgrade was refused with a 401. The reason is the error's code. */
  unauthorized: 4401,
  /** The upgrade was refused with a 403. The reason is the error's code. */
  forbidden: 4403,
} as const;

export const SOCKET_MAX_BYTES = 64 * 1024;
export const SOCKET_BUFFER_BYTES = 1024 * 1024;
/** How many messages of one connection may wait for their handlers. */
export const SOCKET_BUFFER_MESSAGES = 32;
/** What a close frame has room for beside its code. */
export const SOCKET_REASON_BYTES = 123;
const ROOM_MAX_BYTES = 200;
/** The length of a sequence's signature: base64url of an HMAC, cut short. */
export const SOCKET_SIGNATURE_LENGTH = 22;

export const byteLength = (value: string) =>
  new TextEncoder().encode(value).byteLength;

export const encodeFrame = (event: string, data: unknown) =>
  JSON.stringify({ event, data });

/** Adds the room and signed sequence to an encoded frame of a socket with replay. */
export const replayFrame = (frame: string, room: string, seq: string) =>
  `${frame.slice(0, -1)},"room":${JSON.stringify(room)},"seq":${JSON.stringify(seq)}}`;

/** The longest signed sequence: two 20-digit numbers and a signature. */
const LONGEST_SEQ = `${"9".repeat(20)}-${"9".repeat(20)}.${"x".repeat(SOCKET_SIGNATURE_LENGTH)}`;

/** Bytes an emit to `room` gains when replay adds its `room` and signed `seq` on delivery. */
export const replayHeadroom = (room: string) =>
  byteLength(replayFrame("{}", room, LONGEST_SEQ)) - 2;

export function isSocketEnvelope(
  value: unknown,
): value is { event: string; data: unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "event" in value &&
    typeof value.event === "string" &&
    "data" in value &&
    Object.keys(value).length === 2
  );
}

/** `prefix:value`, at most 200 bytes, without control characters. */
export function isSocketRoom(value: unknown): value is string {
  return (
    typeof value === "string" &&
    // eslint-disable-next-line no-control-regex
    /^[A-Za-z][\w-]*:[^\u0000-\u001f\u007f]+$/.test(value) &&
    byteLength(value) <= ROOM_MAX_BYTES
  );
}

/** A replay sequence: `<number>-<number>`, the shape of a Redis stream id, then `.` and the server's signature for its room. */
const SIGNED_SEQ = new RegExp(
  `^\\d{1,20}-\\d{1,20}\\.[\\w-]{${SOCKET_SIGNATURE_LENGTH}}$`,
);

export const isSocketSeq = (value: unknown): value is string =>
  typeof value === "string" && SIGNED_SEQ.test(value);

export const signSeq = (seq: string, signature: string) =>
  `${seq}.${signature}`;

/** The sequence and signature of a signed sequence. */
export const splitSeq = (signed: string) =>
  signed.split(".") as [seq: string, signature: string];
