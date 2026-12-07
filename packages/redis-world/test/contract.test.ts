import { createWorld } from "../src/index.js";
import { worldContract } from "./world-contract.js";

worldContract({
  createWorld,
  isolate: () => ({}),
});
