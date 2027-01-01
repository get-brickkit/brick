import { createFileRoute } from "@tanstack/react-router";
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
        Requests per second, from one process. Longer is better. Each request
        validates its input, reads 50 posts and their authors with Drizzle, and
        checks the output.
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
              <span className="bench-tip" aria-hidden="true">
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
          No clear winner. Most are too close to call.
        </p>
      )}
    </figure>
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
          Brick is not the fastest framework here. On most routes it uses more
          CPU than Hono, Elysia and Hyper. At {run.rate.toLocaleString("en-US")}{" "}
          requests a second, the median answer takes about the same time from
          all of them.
        </p>
      </header>

      <Headline />

      <p className="bench-same">
        Every app does the same work: it validates the input, reads Postgres
        with Drizzle, checks the output, serves an OpenAPI document and has a
        typed client. An app gets a number only after it passes the same tests.
      </p>

      <section aria-labelledby="cpu">
        <h2 id="cpu">CPU for one request</h2>
        <p>
          Microseconds of server CPU, at full load. Shorter is better. The
          second bar of each framework is the same app compiled with Bun AOT.
          Each chart has its own scale, and the thin line goes from the lowest
          to the highest of {run.rounds} rounds. Results are tied when their
          rounds overlap, or when they are within 3%.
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
          Time to answer, at {run.rate.toLocaleString("en-US")} requests a
          second
        </h2>
        <p>
          Milliseconds, all on one scale. The median says what most requests
          get, and p99 what the slowest one in a hundred gets.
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
          Bun AOT changes these the most. It takes Brick from{" "}
          {resultOf("brick-quiet").start[0].toFixed(0)} to{" "}
          {resultOf("brick-quiet-aot").start[0].toFixed(0)} ms to start, and
          from {resultOf("brick-quiet").memory} to{" "}
          {resultOf("brick-quiet-aot").memory} MB after the load.
        </p>
        <div className="bench-grid bench-grid-pairs">
          <Chart
            title="Start"
            note="From the process to the first answer."
            unit="ms"
            max={Math.max(...frameworks.map((it) => resultOf(it.bun).start[2]))}
            pick={(result) => result.start}
          />
          <Chart
            title="Memory"
            note="After the whole load, measured once."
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
            <strong>The Postgres driver.</strong> Brick uses Effect’s own
            driver, and the others use <code>pg</code>. The routes that read the
            database compare the framework and its driver together.
          </li>
          <li>
            <strong>The request log.</strong> Brick writes one unless you turn
            it off. It is off in the charts, because the others write none. The
            tables have both.
          </li>
          <li>
            <strong>The output check.</strong> Brick and Elysia check it
            themselves. Hono does not, so its handlers do. Hyper has a plugin
            that it advises against in production, so the charts check in the
            handler, and the tables have both.
          </li>
          <li>
            <strong>Versions.</strong> Brick is {run.brick}, and Elysia 2 is a
            release candidate.
          </li>
          <li>
            <strong>The AOT build.</strong> Brick is compiled with{" "}
            <code>brick build --compile</code>, and Elysia 2 with its own build
            plugin. Both prepare their schemas. The others use{" "}
            <code>bun compile</code>. Elysia 1.4 keeps the names in its code,
            because shortening them turned off some of its input checks.
          </li>
          <li>
            <strong>One laptop.</strong> The server, Postgres and the load tool
            shared one {run.cpu}. That limits the requests per second of the
            database routes, most of all for the faster frameworks. Expect other
            numbers on a server.
          </li>
        </ul>
      </section>

      <section aria-labelledby="numbers">
        <h2 id="numbers">All the numbers</h2>
        <p>
          Medians, with the lowest and the highest round below. Measured on{" "}
          {formatDate(run.date)} with Bun {run.bun}, {run.connections}{" "}
          connections and a pool of {run.pool}, in {run.rounds} rounds of{" "}
          {run.seconds} second for each route. {(run.requests / 1e6).toFixed(1)}{" "}
          million requests, {run.errors} errors.{" "}
          <a href={`/benchmarks/${run.date}.json`}>Every sample, as JSON</a>.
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
