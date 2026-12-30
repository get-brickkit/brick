import {
  CalendarClockIcon,
  FastForwardIcon,
  HourglassIcon,
  KeyRoundIcon,
  RadioIcon,
  SendIcon,
  Table2Icon,
  TriangleAlertIcon,
} from "@/components/icons";

import { site } from "./site";

/** What the log beside the wall shows, in this order. Examples, not a recording. */
export const calls = [
  { kind: "Route", what: "POST /api/shop/quote" },
  { kind: "Table", what: "GET /api/shop/order/7" },
  { kind: "Event", what: "order shipped" },
  { kind: "Listener", what: "receipt sent" },
  { kind: "Workflow", what: "sleeps for 3 days" },
  { kind: "Socket", what: "order 7 is on its way" },
  { kind: "Schedule", what: "nightly cleanup" },
  { kind: "Retry", what: "mail server is back" },
  { kind: "Workflow", what: "wakes up, asks for a review" },
];

type Sponsor = {
  name: string;
  url: string;
  /** A path in public/. */
  logo: string;
};

/** The monthly tiers on GitHub Sponsors, largest first. */
export const sponsorTiers: {
  size: "large" | "medium" | "small";
  label: string;
  price: number;
  sponsors: Sponsor[];
}[] = [
  { size: "large", label: "Large logo", price: 500, sponsors: [] },
  { size: "medium", label: "Logo", price: 100, sponsors: [] },
  { size: "small", label: "Small logo", price: 25, sponsors: [] },
];

/** What one action gives you. Each answer is from a run of `actionSnippet`. */
export const results = [
  { name: "A route", shown: "POST /api/shop/quote" },
  { name: "Checked input", shown: '400  /quantity: "Expected integer"' },
  { name: "A typed client", shown: "await api.shop.quote({ quantity: 2 })" },
  { name: "API docs", shown: "/docs and /openapi.json" },
  { name: "A dashboard", shown: "each call, with its logs and queries" },
];

/** The parts that come with Brick, in the order of the wall. */
export const parts = [
  {
    name: "Tables",
    icon: Table2Icon,
    text: "Point Brick at a Drizzle table. Get list, create, update and delete.",
    docs: "resources-and-crud",
  },
  {
    name: "Events",
    icon: SendIcon,
    text: "Saved together with your data, and sent again when a listener fails.",
    docs: "events-and-listeners",
  },
  {
    name: "Workflows",
    icon: HourglassIcon,
    text: "Wait three days in the middle of a function. A restart is no problem.",
    docs: "workflows",
  },
  {
    name: "Schedules",
    icon: CalendarClockIcon,
    text: "Run a job every night. Once, on any number of servers.",
    docs: "schedules",
  },
  {
    name: "Realtime",
    icon: RadioIcon,
    text: "Send live updates to typed rooms over WebSockets.",
    docs: "websockets",
  },
  {
    name: "Errors",
    icon: TriangleAlertIcon,
    text: "The client knows each way that a call can fail.",
    docs: "errors",
  },
  {
    name: "Access",
    icon: KeyRoundIcon,
    text: "Say who may call an action, and how often.",
    docs: "guards",
  },
  {
    name: "Tests",
    icon: FastForwardIcon,
    text: "Move the clock yourself. No test has to wait.",
    docs: "guides/test-with-a-fake-clock",
  },
];

export const questions = [
  {
    ask: "Do I need to know Effect?",
    answer:
      "Only a little to start. A function reads like async code, with yield* where you would write await. The tutorial teaches the rest while you build.",
  },
  {
    ask: "Which databases work?",
    answer:
      "SQLite and Postgres, through Drizzle. Start with one SQLite file, and use Postgres when you run more than one process.",
  },
  {
    ask: "Can I keep my front end?",
    answer:
      "Yes. The typed client runs in any browser app and has helpers for TanStack Query. Brick can also serve your built front end.",
  },
  {
    ask: "Where can I run it?",
    answer:
      "Anywhere Bun runs, such as your own server or a Docker container. Brick also runs on Cloudflare Workers, and an app can serve on Node, where some parts still need Bun.",
  },
  {
    ask: "Is it ready for production?",
    answer: `Brick is at version ${site.version}, so some things still change between versions. The changelog says what to do before each upgrade. Our own uptime monitor, Wakebird, runs on it.`,
  },
  {
    ask: "What does it cost?",
    answer: "Nothing. Brick is open source, under the MIT license.",
  },
];

export const agentPrompt = `Help me build a Brick app. Start by reading https://www.brickkit.dev/llms.txt, then https://www.brickkit.dev/docs/quickstart.md, and follow the quickstart's steps.

Schemas come from effect/Schema. Callbacks are generator functions or return Effects. Errors are Schema.TaggedError classes listed in \`errors\`. Read the installed @brickkit/core types before you use an API, and never write Effect code from memory.

1. Create the project: \`bunx @brickkit/cli new my-app --yes\`, then \`cd my-app\`. It installs the packages, links the Brick skill, and writes AGENTS.md and a brick.config.ts that turns on Brick's lint rules. \`recommended\` catches bugs TypeScript misses, such as an Effect that never runs or a record action with no access check. \`layout\` keeps one definition per file in the folders described at https://www.brickkit.dev/docs/project-structure.md.
2. Run \`bun dev\` and call the sample action with curl: \`curl localhost:4000/api/todos/get-summary\`.
3. Connect the dashboard's MCP server: \`claude mcp add --transport http brick http://127.0.0.1:9400/mcp\`. When a call fails, read the error and the trace there before you read code.

Then STOP and ASK ME what I want to build. After each change run \`bun run lint\`, \`bun run typecheck\` and \`bun test\`, and fix what they report before you move on.`;
