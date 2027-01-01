export const HELLO = "Hello, World!";
/** 50 rows, each with an object in it. */
export const POSTS = Array.from({ length: 50 }, (_, index) => ({
  id: index + 1,
  title: `Post ${index + 1}`,
  body: "lorem ipsum ".repeat(20),
  createdAt: "2026-12-31T12:00:00.000Z",
  author: { id: (index % 7) + 1, name: `User ${(index % 7) + 1}` },
}));
