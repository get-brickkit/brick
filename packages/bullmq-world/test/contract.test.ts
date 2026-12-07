import { worldContract } from "../../redis-world/test/world-contract.js";
import { createWorld } from "../src/index.js";

worldContract({
  createWorld,
  // BullMQ keeps its queue under its own prefix, not `keyPrefix`.
  isolate: (id) => ({ jobPrefix: `w_${id}_` }),
});
