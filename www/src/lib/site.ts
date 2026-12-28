import corePackage from "../../../packages/core/package.json";
import { repoUrl } from "./shared";

export const site = {
  name: "Brick",
  url: "https://www.brickkit.dev",
  title: "Brick: the backend framework for Effect",
  description:
    "Open-source backend framework for Effect, on Bun. Write actions and Drizzle tables once, and get HTTP routes, OpenAPI, a typed client, MCP tools and a dev dashboard.",
  repo: repoUrl,
  sponsor: "https://github.com/sponsors/Chandraprakash-Darji",
  version: corePackage.version,
};
