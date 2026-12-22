import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import Shop from "./worker";

export default Alchemy.Stack(
  "proof",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const shop = yield* Shop;
    return { url: shop.url };
  }),
);
