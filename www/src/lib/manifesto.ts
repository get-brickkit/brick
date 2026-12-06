/** The manifesto copy. Text between backticks renders as code. */
export const manifesto = {
  title: ["backends keep growing glue.", "write it once. delete the rest."],
  subtitle:
    "Brick turns one typed definition into the route, the client, the OpenAPI document and the events around it.",
  tags: [
    "actions",
    "resources",
    "events",
    "workflows",
    "schedules",
    "sockets",
    "files",
    "mcp",
  ],
  beliefs: [
    {
      title: "backends are mostly glue.",
      text: "most of a backend is not your product. it is a route, a validator, a client, an OpenAPI file, a doc page and a tool manifest, all describing one operation. they drift. someone forgets one. we think the operation is the unit. you write it once, and the rest comes from it. renaming a column should touch the table. it should not touch the route, the client and the docs too.",
    },
    {
      title: "one definition is the feature.",
      text: "an action is a typed unit of work. it is an HTTP route, a function you call in process, an OpenAPI entry and a call on the generated client. same input schema, same guards, same errors. call it from a test, from the browser or from another service, and the same validation and authorization run first. there is no second implementation to keep honest.",
    },
    {
      title: "Effect is the only way.",
      text: "Brick 0.17 removes the Promise and Elysia API. one package, `@brickkit/core`, written on Effect. TypeBox schemas and async callbacks give way to Effect schemas and generators. we pick Effect's ergonomics over compatibility. two ways to do each thing means two sets of docs, two sets of bugs, and an agent that guesses which one you meant. you migrate once.",
    },
    {
      title: "the wire is a contract.",
      text: "routes, methods, the error JSON, the `x-trace-id` header, the `brick.v1` socket protocol. they do not change under you. the typed client is generated from them, so an upgrade does not break a browser you already shipped. a test replays responses recorded from classic core. where one differs, the migration guide says so. we treat a wire change as a breaking change, whatever the types say.",
    },
    {
      title: "errors are declared.",
      text: "an action lists the errors it can raise: a code, a status, a message. they become part of its type. the caller sees the list. a listener handles each code by name. the client throws the same code it was sent. over the wire it is one JSON shape: `name`, `code`, `message`, `status`. an unplanned failure stays unplanned, and it looks like one.",
    },
    {
      title: "events travel with the data.",
      text: "an event is written to the outbox in the same transaction as the row. listeners get it after the commit. a crash cannot leave a row with no event, or an event for a row that rolled back. delivery is at least once, and each delivery carries an id you use to stay idempotent. we say that out loud.",
    },
    {
      title: "long work survives restarts.",
      text: "mark a listener or schedule `workflow: true` and its steps are durable. a finished activity does not run again after a restart. a timer set for friday still fires on friday. `DurableClock` and `DurableDeferred` cover the waits. you deploy in the middle of an order, and the order finishes. side effects go inside activities. the docs say so.",
    },
    {
      title: "your data is your data.",
      text: "the outbox, schedules, audit log and workflow state are tables in your database, in your schema, on Postgres or SQLite, with the same columns when you upgrade. patches that backfill rows are logged in `brick_patches`. you query them, back them up, migrate them. no hosted service holds your state, so there is nothing to export.",
    },
    {
      title: "nothing is exposed by default.",
      text: "a table serves no field until you opt in. each read, create, update and filter is a line you wrote. guards and row scoping run before the query does. leave a column out and the API cannot read, filter or change it. an opt-in costs one line. a leak costs a postmortem. forgetting is safe. the dangerous mistake is the one you make on purpose.",
    },
    {
      title: "REST is the only wire.",
      text: "every action is a route you can hit with curl. no second protocol, no RPC layer, no schema language to learn. the typed client, the OpenAPI document and the dashboard all speak it. sockets and tools reuse the same definitions. we add a transport when a real user asks for one and has a case we can test. until then you have one thing to debug.",
    },
    {
      title: "delete before adding.",
      text: "every feature costs reading time, test time and sync time. 0.17 removes about 65,000 lines: the classic API, its shims, its compatibility leftovers. `@brickkit/core` is the only package your code imports. no deprecated aliases. no flag that brings the old behavior back. when we port a feature, the tests go with it, or the guide lists the gap.",
    },
    {
      title: "agents build with Brick too.",
      text: "the Brick skill ships in the npm package, and `npx skills add get-brickkit/brick --skill brick` installs it. every docs page has a markdown URL, and `llms.txt` lists them. your tools reach other agents over MCP. the dev dashboard runs its own MCP server, so an agent reads the failing trace before it guesses. one fixed set of primitives is cheaper to prompt.",
    },
  ].map((belief) => ({
    ...belief,
    id: belief.title.replace(/\.$/, "").replace(/\W+/g, "-").toLowerCase(),
  })),
  closing: {
    title: "lay the first brick.",
    text: "install, define an action, and run it on Bun.",
  },
  signature: "Chandra Prakash, maintainer",
};
