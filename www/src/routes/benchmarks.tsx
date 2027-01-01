import { createFileRoute, Link } from "@tanstack/react-router";
import {
  frameworks,
  resultOf,
  routes,
  run,
  variants,
  winnersOf,
  type Range,
} from "@/lib/benchmarks";
import { formatDate } from "@/lib/date";
import { marketingPages, socialMeta } from "@/lib/social";
import "@/styles/benchmarks.css";

export const Route = createFileRoute("/benchmarks")({
  head: () => ({
    meta: socialMeta({
      ...marketingPages["/benchmarks"],
      path: "/benchmarks",
    }),
  }),
  component: Benchmarks,
});

type Result = ReturnType<typeof resultOf>;

/** The chart on top: reading 50 posts, the database route on which every server was the limit. */
const headline = frameworks
  .flatMap(({ name, bun, aot }) => [
    { name, runtime: "Bun", rps: resultOf(bun).rps.list![0] },
    { name, runtime: "Bun AOT", rps: resultOf(aot).rps.list![0] },
  ])
  .sort((a, b) => b.rps - a.rps);

function Headline() {
  return (
    <section className="bench-headline" aria-labelledby="headline">
      <h2 id="headline">Read 50 posts from Postgres</h2>
      <p>
        The chart shows requests per second from one server process. A longer
        bar is better. For each request, the server validates the input, reads
        50 posts and their authors with Drizzle, and checks the output.
      </p>
      <ol>
        {headline.map(({ name, runtime, rps }) => (
          <li key={name + runtime} data-brick={name === "Brick" || undefined}>
            <span className="bench-name">
              {name} <small>{runtime}</small>
            </span>
            <span className="bench-lane" aria-hidden="true">
              <span style={{ width: `${(rps / headline[0]!.rps) * 100}%` }} />
            </span>
            <span className="bench-rate">
              {rps.toLocaleString("en-US")} <small>req/s</small>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** One small chart: two bars for each framework, from zero: as it is, and with Bun AOT. A line goes from the lowest to the highest round. */
function Chart({
  title,
  note,
  unit,
  digits = 0,
  max,
  pick,
}: {
  title: string;
  note?: string;
  unit: string;
  digits?: number;
  /** The end of the scale, for charts that share one. */
  max?: number;
  pick: (result: Result) => Range;
}) {
  const rows = frameworks.flatMap(({ name, bun, aot }) => [
    { name, aot: false, range: pick(resultOf(bun)) },
    { name, aot: true, range: pick(resultOf(aot)) },
  ]);
  const winners = winnersOf(rows.map(({ range }) => range));
  const end = max ?? Math.max(...rows.map(({ range }) => range[2]));
  const at = (value: number) => `${(value / end) * 100}%`;
  return (
    <figure className="bench-chart">
      <figcaption>
        <h3>{title}</h3>
        {note ? <p>{note}</p> : null}
      </figcaption>
      <ul>
        {rows.map(({ name, aot, range: [median, low, high] }, index) => (
          <li
            key={name + aot}
            data-brick={name === "Brick" || undefined}
            data-aot={aot || undefined}
            data-winner={winners.includes(index) || undefined}
          >
            <span>
              {aot ? <span className="sr-only">{name} </span> : name}
              {aot ? "AOT" : null}
            </span>
            <span className="bench-track">
              <span className="bench-bar" style={{ width: at(median) }} />
              {high > low ? (
                <span
                  className="bench-range"
                  style={{ left: at(low), width: at(high - low) }}
                />
              ) : null}
              {winners.includes(index) ? (
                <span className="bench-winner" style={{ left: at(high) }}>
                  {winners.length > 1 ? "Tied first" : "Winner"}
                </span>
              ) : null}
            </span>
            <span className="bench-value">
              {median.toFixed(digits)} {unit}
            </span>
            {high > low ? (
              <span className="bench-tip">
                {name}
                {aot ? " AOT" : ""}: {low.toFixed(digits)} to{" "}
                {high.toFixed(digits)} {unit}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {winners.length ? null : (
        <p className="bench-tied">
          There is no winner, because more than half of the results are tied.
        </p>
      )}
    </figure>
  );
}

/** The CPU at the fixed rate, on the route where Brick is furthest above the lowest result. All run on Bun, without AOT. */
const gap = routes
  .flatMap(({ id, name }) => {
    const [brick, ...others] = frameworks.flatMap(
      (it) => resultOf(it.bun).busy[id]?.slice(0, 1) ?? [],
    );
    return brick === undefined
      ? []
      : [{ route: name, brick, least: Math.min(...others) }];
  })
  .reduce((a, b) => (b.brick - b.least > a.brick - a.least ? b : a));

const reasons = [
  {
    title: "Events are saved with your data",
    text: "Brick writes an event in the same transaction as the change that caused it. When a listener fails, Brick runs it again.",
    link: "How events are delivered",
    to: "events-and-listeners",
  },
  {
    title: "Workflows continue after a restart",
    text: "Brick saves each finished step in your database. A workflow can sleep for days without a running process.",
    link: "How workflows save their steps",
    to: "workflows",
  },
  {
    title: "A schedule runs once for all your servers",
    text: "The servers share a database table, so one of them runs each job. If that server stops, another server takes over.",
    link: "How schedules are shared",
    to: "schedules",
  },
  {
    title: "One declaration gives a table eight routes",
    text: "You choose which fields a client can read, create, update, filter, and sort. Brick serves the routes and describes them in OpenAPI.",
    link: "How to serve a table",
    to: "resources-and-crud",
  },
  {
    title: "The client knows the errors of each action",
    text: "You list the errors that an action can return. TypeScript checks the action against that list, and the typed client has the same list.",
    link: "How to declare errors",
    to: "errors",
  },
  {
    title: "You can see what a request did",
    text: "When you turn on telemetry, the dashboard shows each SQL statement, outgoing call, and log line of a request on one timeline.",
    link: "What a trace shows",
    to: "dashboard/requests-and-traces",
  },
];

function Reasons() {
  return (
    <section aria-labelledby="reasons">
      <h2 id="reasons">Why use Brick if others are faster</h2>
      <p>
        We measured Read one and Create at {run.rate.toLocaleString("en-US")}{" "}
        requests per second. The larger gap is on {gap.route}. Without AOT,
        Brick uses {gap.brick.toFixed(0)}% of one CPU core there, and the lowest
        result is {gap.least.toFixed(0)}%. In return, Brick includes parts that
        you would otherwise build or add yourself. The benchmark uses none of
        the parts in this list:
      </p>
      <ul className="bench-reasons">
        {reasons.map(({ title, text, link, to }) => (
          <li key={to}>
            <h3>{title}</h3>
            <p>{text}</p>
            <Link to="/docs/$" params={{ _splat: to }}>
              {link}
            </Link>
          </li>
        ))}
      </ul>
      <p className="bench-same">
        Events, workflows, and schedules keep their state in your SQLite or
        Postgres database, so you do not run a separate queue for them. Choose
        another framework if CPU per request decides your costs, or if your team
        does not want to learn <a href="https://effect.website">Effect</a>.
        Every Brick handler uses Effect.
      </p>
    </section>
  );
}

function Numbers({
  title,
  digits = 0,
  pick,
}: {
  title: string;
  digits?: number;
  pick: (result: Result) => Record<string, Range>;
}) {
  const text = (value: number) =>
    value.toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  return (
    <div className="bench-table">
      <table>
        <caption>{title}</caption>
        <thead>
          <tr>
            <th scope="col">Framework</th>
            {routes.map(({ id, name }) => (
              <th key={id} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {variants.map(({ id, name }) => {
            const values = pick(resultOf(id));
            return (
              <tr key={id}>
                <th scope="row">{name}</th>
                {routes.map((route) => {
                  const [median, low, high] = values[route.id]!;
                  return (
                    <td key={route.id}>
                      {text(median)}
                      <small>
                        {text(low)} to {text(high)}
                      </small>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Benchmarks() {
  const latencies = frameworks.flatMap((it) =>
    (["bun", "aot"] as const).flatMap((each) => {
      const { p50, p99 } = resultOf(it[each]);
      return [p50, p99].flatMap((routesOf) =>
        Object.values(routesOf).map((range) => range[2]),
      );
    }),
  );
  const slowest = Math.max(...latencies);
  return (
    <main className="bench-page">
      <header>
        <h1>Benchmarks</h1>
        <p>
          Brick is not the fastest framework here. On most routes, it uses more
          CPU than Hono, Elysia, and Hyper. At{" "}
          {run.rate.toLocaleString("en-US")} requests per second, the median
          response time of every framework is below one millisecond.
        </p>
      </header>

      <Headline />

      <p className="bench-same">
        Every app has the same routes, an OpenAPI document, and a typed client.
        We measure an app only after it passes the same tests as the others. You
        can{" "}
        <a href="https://github.com/get-brickkit/brick-benchmarks">
          read the code and run the benchmark
        </a>{" "}
        yourself.
      </p>

      <Reasons />

      <section aria-labelledby="cpu">
        <h2 id="cpu">CPU for one request</h2>
        <p>
          The charts show microseconds of server CPU at full load. A shorter bar
          is better. The second bar of each framework is the same app, compiled
          ahead of time with Bun AOT. Each chart has its own scale. The thin
          line runs from the lowest to the highest of {run.rounds} rounds. Two
          results are tied when their rounds overlap, or when their medians are
          within 3% of each other.
        </p>
        <div className="bench-grid">
          {routes.map(({ id, name, work }) => (
            <Chart
              key={id}
              title={name}
              note={work}
              unit="µs"
              digits={1}
              pick={(result) => result.cpu[id]!}
            />
          ))}
        </div>
      </section>

      <section aria-labelledby="latency">
        <h2 id="latency">
          Response time at {run.rate.toLocaleString("en-US")} requests per
          second
        </h2>
        <p>
          The charts show milliseconds, and all four use one scale. Half of the
          requests finish within the median. Out of 100 requests, 99 finish
          within the p99.
        </p>
        <div className="bench-grid bench-grid-pairs">
          {(["post", "create"] as const).flatMap((id) =>
            (["p50", "p99"] as const).map((percentile) => (
              <Chart
                key={id + percentile}
                title={`${id === "post" ? "Read one" : "Create"}, ${percentile === "p50" ? "median" : "p99"}`}
                unit="ms"
                digits={2}
                max={slowest}
                pick={(result) => result[percentile][id]!}
              />
            )),
          )}
        </div>
      </section>

      <section aria-labelledby="start">
        <h2 id="start">Start and memory</h2>
        <p>
          Without AOT, Brick starts in{" "}
          {resultOf("brick-quiet").start[0].toFixed(0)} ms and uses{" "}
          {resultOf("brick-quiet").memory} MB after the load. Both are the
          highest on this page. With AOT, Brick starts in{" "}
          {resultOf("brick-quiet-aot").start[0].toFixed(0)} ms and uses{" "}
          {resultOf("brick-quiet-aot").memory} MB.
        </p>
        <div className="bench-grid bench-grid-pairs">
          <Chart
            title="Start"
            note="Time from the start of the process to its first response."
            unit="ms"
            max={Math.max(...frameworks.map((it) => resultOf(it.bun).start[2]))}
            pick={(result) => result.start}
          />
          <Chart
            title="Memory"
            note="Memory after the whole load, measured once."
            unit="MB"
            max={Math.max(...frameworks.map((it) => resultOf(it.bun).memory))}
            pick={({ memory }) => [memory, memory, memory]}
          />
        </div>
      </section>

      <section aria-labelledby="equal">
        <h2 id="equal">What is not equal</h2>
        <ul className="bench-notes">
          <li>
            <strong>The Postgres driver.</strong> Brick uses Effect’s driver,
            and the other apps use <code>pg</code>. On the database routes, each
            result is for the framework and its driver together.
          </li>
          <li>
            <strong>The request log.</strong> Brick writes a request log by
            default, and the other apps write none. The charts show Brick with
            the log turned off. The tables show Brick with the log and without
            it.
          </li>
          <li>
            <strong>The output check.</strong> Brick and Elysia check the output
            themselves. Hono does not, so its handlers check it. Hyper has a
            plugin for the check, but Hyper advises against that plugin in
            production. The charts show Hyper with the check in the handler, and
            the tables also show it with the plugin.
          </li>
          <li>
            <strong>The versions.</strong> Brick is {run.brick}. Elysia 2 is a
            release candidate.
          </li>
          <li>
            <strong>The AOT build.</strong> We compile Brick with{" "}
            <code>brick build --compile</code> and Elysia 2 with its own build
            plugin. Both prepare their schemas during the build. We compile the
            other apps with <code>bun compile</code>. The build of Elysia 1.4
            keeps the original names in the code, because some input checks
            stopped working with shortened names.
          </li>
          <li>
            <strong>The computer.</strong> The server, Postgres, and the load
            tool share one {run.cpu}. They compete for its CPU, so the faster
            frameworks could serve more requests on the database routes than the
            tables show. Results on your server will differ.
          </li>
        </ul>
      </section>

      <section aria-labelledby="numbers">
        <h2 id="numbers">All the numbers</h2>
        <p>
          Each cell shows the median, with the lowest and the highest round
          below it. We ran the benchmark on {formatDate(run.date)} with Bun{" "}
          {run.bun}, {run.connections} connections, and a pool of {run.pool}{" "}
          database connections. Each route ran for {run.rounds} rounds of{" "}
          {run.seconds} second. The servers answered{" "}
          {(run.requests / 1e6).toFixed(1)} million requests with {run.errors}{" "}
          errors. Download{" "}
          <a href={`/benchmarks/${run.date}.json`}>every sample as JSON</a>.
        </p>
        <Numbers
          title="CPU for one request, µs"
          digits={1}
          pick={({ cpu }) => cpu}
        />
        <Numbers title="Requests per second" pick={({ rps }) => rps} />
      </section>
    </main>
  );
}
