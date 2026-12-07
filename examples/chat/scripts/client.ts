import { createBrickClient } from "@brickkit/core/client";
import { contract } from "../_brick/contract";

setTimeout(() => {
  console.error("No answer from the server after 10 seconds");
  process.exit(1);
}, 10_000).unref();

const nickname = process.argv[2] ?? "ada";
const api = createBrickClient({
  baseUrl: process.env.CHAT_URL ?? "http://localhost:4100",
  contract,
  headers: { authorization: `Bearer ${nickname}` },
});

const room = await api.chat.room.create({ name: `${nickname}'s room` });

const live = api.chat.live.connect({ token: () => nickname });
const received = new Promise<{ author: string; text: string }>((resolve) =>
  live.on("message", resolve),
);
await live.ready;
await live.join(`room:${room.id}`);

await api.chat.postMessage({ roomId: room.id, text: "hello from the client" });
const pushed = await received;
console.log(`pushed over the socket: ${pushed.author}: ${pushed.text}`);

const { items } = await api.chat.history({ roomId: room.id });
console.log(`history holds ${items.length} message`);
live.close();
