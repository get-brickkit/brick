import { createServerFn } from "@tanstack/react-start";

import { getBlogPosts } from "./blog";
import { once } from "./once";

const askPosts = createServerFn({ method: "GET" }).handler(() =>
  getBlogPosts(),
);

/** Every post without its content, newest first. */
export const loadPosts = once(() => askPosts());
