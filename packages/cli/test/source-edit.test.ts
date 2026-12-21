import { describe, expect, it } from "bun:test";
import { addImport, addToCall, code, parses } from "../src/source-edit";

/** The items of the `services` array of an edited entry, read by running it. */
function elements(source: string): string[] {
  const array = /services:\s*(\[[^\]]*\])/.exec(source)![1]!;
  const names = new Proxy(
    {},
    { get: (_, key) => String(key), has: () => true },
  );
  // eslint-disable-next-line no-new-func
  return new Function("names", `with (names) { return ${array}; }`)(names);
}

const brick = (body: string) =>
  `import * as Brick from "@brickkit/core";\n\nexport default Brick.App(${body});\n`;
const services = (source: string, item = "billing") =>
  addToCall(source, "Brick.App", ["services"], item, "array");

describe("addToCall", () => {
  it("adds to a one-line array", () => {
    expect(services(brick("{ services: [orders] }"))).toContain(
      "{ services: [orders, billing] }",
    );
  });

  it("adds to an empty array, with or without spaces", () => {
    expect(services(brick("{ services: [] }"))).toContain(
      "services: [billing]",
    );
  });

  it("adds after the last item of a multi-line array, with or without a trailing comma", () => {
    expect(services(brick("{\n  services: [\n    orders,\n  ],\n}"))).toContain(
      "    orders,\n    billing,\n  ],",
    );
    expect(services(brick("{\n  services: [\n    orders\n  ],\n}"))).toContain(
      "    orders,\n    billing,\n  ],",
    );
  });

  it("skips brackets and commas inside strings and comments", () => {
    const source = brick(
      `{ name: "a]b", /* [ */ services: [orders, // ]\n  support], other: [1] }`,
    );
    expect(services(source)).toContain("support,\n  billing]");
  });

  it("creates the property and the parents that are missing", () => {
    expect(services(brick("{ requestLogging: false }"))).toContain(
      "{ requestLogging: false, services: [billing] }",
    );
    expect(
      addToCall(
        brick("{ services: [] }"),
        "Brick.App",
        ["events", "listeners"],
        "hear",
        "array",
      ),
    ).toContain("services: [], events: { listeners: [hear] }");
    expect(
      addToCall(
        brick("{ events: { schedules: [a] } }"),
        "Brick.App",
        ["events", "listeners"],
        "hear",
        "array",
      ),
    ).toContain("events: { schedules: [a], listeners: [hear] }");
  });

  it("adds a property to an object", () => {
    const source = `const database = Brick.Database({ sqlite: ":memory:", tables: { a } });`;
    expect(
      addToCall(source, "Brick.Database", ["tables"], "b: bTable", "object"),
    ).toContain("tables: { a, b: bTable }");
  });

  it("gives up on a shape it does not read", () => {
    expect(services(brick("config"))).toBeUndefined();
    expect(services(brick("{ services }"))).toBeUndefined();
    expect(services(brick("{ services: all }"))).toBeUndefined();
    expect(services(brick(`{ "services": [orders] }`))).toBeUndefined();
    expect(services(brick("{ ...base }"))).toBeUndefined();
    expect(
      services("export default other({ services: [a] });"),
    ).toBeUndefined();
    expect(
      addToCall(
        brick("{ events: shared }"),
        "Brick.App",
        ["events", "listeners"],
        "x",
        "array",
      ),
    ).toBeUndefined();
  });

  it("gives up when the edit would not parse", () => {
    expect(services(brick("{ services: [orders ] ] }"))).toBeUndefined();
  });

  it("follows Brick.App(options) to the object the entry declares (the brick new shape)", () => {
    const source = `import * as Brick from "@brickkit/core";
import { orders } from "./services/orders/orders.service";

export const appOptions = {
  services: [orders],
  requestLogging: false,
};

export default Brick.App(appOptions);
`;
    const next = services(source)!;
    expect(next).toContain("  services: [orders, billing],");
    expect(next).toContain("export default Brick.App(appOptions);");
    expect(parses(next)).toBe(true);
    const typed = `const options: AppOptions = { services: [orders] };\nexport default Brick.App(options);\n`;
    expect(services(typed)).toContain("services: [orders, billing]");
    const satisfied = `const options = { services: [orders] } satisfies AppOptions;\nexport default Brick.App(options);\n`;
    expect(services(satisfied)).toContain("services: [orders, billing]");
  });

  it("gives up when Brick.App(options) has no literal to follow", () => {
    expect(services(`export default Brick.App(appOptions);\n`)).toBeUndefined();
    expect(
      services(
        `const appOptions = makeOptions();\nexport default Brick.App(appOptions);\n`,
      ),
    ).toBeUndefined();
    expect(
      services(
        `const appOptions = {};\nconst appOptions2 = {};\nexport default Brick.App(appOptions, extra);\n`,
      ),
    ).toBeUndefined();
  });

  it("does not take a call in a comment or a string for the call", () => {
    const real = brick("{ services: [orders] }");
    const commented = `// Brick.App({ services: [x] })\n/* Brick.App({ services: [y] }) */\nconst text = "Brick.App({ services: [z] })";\n${real}`;
    const next = services(commented)!;
    expect(next).toContain("services: [orders, billing]");
    expect(next).toContain("Brick.App({ services: [x] })");
    expect(next).toContain(`"Brick.App({ services: [z] })"`);
    expect(
      services(`// Brick.App({ services: [x] })\nexport default other();\n`),
    ).toBeUndefined();
  });

  it("gives up when more than one call matches", () => {
    const two = `${brick("{ services: [orders] }")}\nexport const other = Brick.App({ services: [] });\n`;
    expect(services(two)).toBeUndefined();
  });

  it("puts the item after the last real token, not after a comment", () => {
    const empty = services(brick("{ services: [ /* none yet */ ] }"))!;
    expect(parses(empty)).toBe(true);
    expect(elements(empty)).toEqual(["billing"]);
    const holey = services(brick("{ services: [ /* none yet */ orders ] }"))!;
    expect(elements(holey)).toEqual(["orders", "billing"]);
    const line = services(
      brick("{\n  services: [\n    orders // the first\n  ],\n}"),
    )!;
    expect(parses(line)).toBe(true);
    expect(line).toContain("orders, // the first");
    expect(elements(line)).toEqual(["orders", "billing"]);
    const trailing = services(
      brick("{\n  services: [\n    orders, // the first\n  ],\n}"),
    )!;
    expect(elements(trailing)).toEqual(["orders", "billing"]);
    expect(trailing).toContain("orders, // the first");
  });

  it("does not add what the array already has", () => {
    const one = brick("{ services: [orders, billing] }");
    expect(services(one)).toBe(one);
    const many = brick("{\n  services: [\n    orders,\n    billing,\n  ],\n}");
    expect(services(many)).toBe(many);
    const other = brick("{ services: [orders, billingExtra] }");
    expect(elements(services(other)!)).toEqual([
      "orders",
      "billingExtra",
      "billing",
    ]);
  });

  it("reads a property only after a brace or a comma, and only a plain array", () => {
    // `services` here is a value in a ternary, not the key.
    const ternary = brick("{ other: cond ? services : [a] }");
    const next = services(ternary)!;
    expect(next).toContain("cond ? services : [a]");
    expect(next).toContain("services: [billing] }");
    expect(services(brick("{ services: cond ? [a] : [b] }"))).toBeUndefined();
    expect(services(brick("{ services: [a].concat(b) }"))).toBeUndefined();
    expect(services(brick("{ services: [a] as const }"))).toBeUndefined();
    expect(services(brick("{ services: [a] ?? b }"))).toBeUndefined();
  });

  it("does not add twice what the array has, in any spelling of the item", () => {
    const source = brick("{ services: [a, billing as never] }");
    expect(services(source)).toBe(source);
    // After `as`, a name is a type, not an item.
    expect(services(brick("{ services: [a as billing] }"))).toContain(
      "[a as billing, billing]",
    );
  });

  it("does not add a second property for a key spelled another way", () => {
    expect(services(brick(`{ ["services"]: [a] }`))).toBeUndefined();
    expect(services(brick(`{ "services": [a] }`))).toBeUndefined();
    expect(
      services(brick(`{ get services() { return [a]; } }`)),
    ).toBeUndefined();
    expect(services(brick(`{ async services() {} }`))).toBeUndefined();
    // A key named in a string or a comment is not a key.
    expect(
      services(brick(`{ other: "services: [a]" /* services: */ }`)),
    ).toContain("services: [billing]");
  });

  it("keeps the line endings of the file", () => {
    const crlf = brick("{\n  services: [\n    orders,\n  ],\n}").replace(
      /\n/g,
      "\r\n",
    );
    const next = services(crlf)!;
    expect(next).toContain("billing");
    expect(next).not.toMatch(/(?<!\r)\n/);
    const bare = brick("{\n  other: 1,\n}").replace(/\n/g, "\r\n");
    expect(services(bare)).not.toMatch(/(?<!\r)\n/);
  });
});

describe("code", () => {
  it("blanks strings and comments, and keeps the length, the line breaks and the quotes", () => {
    const source = `a("x/*y*/"); // import z\n/* line\nimport { q } */ b\n`;
    const masked = code(source);
    expect(masked).toHaveLength(source.length);
    expect(masked.split("\n")).toHaveLength(source.split("\n").length);
    expect(masked).toContain(`a("      ");`);
    expect(masked).not.toMatch(/import|line|\*/);
    expect(masked).toContain(" b");
  });
});

describe("addImport", () => {
  it("does not read an import in a comment as an import", () => {
    const line = `import { billing } from "./billing";`;
    const commented = `/*\n${line}\n*/\nimport { a } from "a";\n/*\nimport { old } from "old";\n*/\nexport const x = 1;\n`;
    const next = addImport(commented, line)!;
    expect(code(next)).toContain(code(line));
    expect(next.indexOf(line, next.indexOf(`import { a }`))).toBeLessThan(
      next.indexOf("import { old }"),
    );
    expect(addImport(`// ${line}\n`, line)).toBe(`${line}\n// ${line}\n`);
  });

  it("goes after the last import, including multi-line and side-effect ones", () => {
    const source = `import { a } from "a";\nimport {\n  b,\n  c,\n} from "b";\nimport "../side";\n\nexport const x = 1;\n`;
    expect(addImport(source, `import { d } from "d";`)).toContain(
      `import "../side";\nimport { d } from "d";\n\nexport`,
    );
  });

  it("does not repeat an import the file has, and refuses a name another import binds", () => {
    const line = `import { billing } from "./services/billing/billing.service";`;
    const has = `import * as Brick from "@brickkit/core";\n${line}\n`;
    expect(addImport(has, line)).toBe(has);
    const multi = `import {\n  billing,\n  other,\n} from "./services/billing/billing.service";\n`;
    expect(addImport(multi, line)).toBe(multi);
    const aliased = `import { billing as b } from "./services/billing/billing.service";\n`;
    expect(addImport(aliased, line)).toContain(line);
    expect(
      addImport(`import { billing } from "./elsewhere";\n`, line),
    ).toBeUndefined();
    expect(
      addImport(`import billing from "./elsewhere";\n`, line),
    ).toBeUndefined();
    expect(
      addImport(`import * as billing from "./elsewhere";\n`, line),
    ).toBeUndefined();
    expect(addImport(`const billing = 1;\n`, line)).toBeUndefined();
    expect(addImport(`function billing() {}\n`, line)).toBeUndefined();
    expect(addImport(`export class billing {}\n`, line)).toBeUndefined();
    // a use of the name is not a binding
    expect(
      addImport(`console.log("billing");\nuse(billing);\n`, line),
    ).toContain(line);
  });

  it("goes first in a file with no import, and is not repeated", () => {
    expect(addImport("export const x = 1;\n", `import { d } from "d";`)).toBe(
      `import { d } from "d";\nexport const x = 1;\n`,
    );
    const once = addImport("", `import { d } from "d";`)!;
    expect(addImport(once, `import { d } from "d";`)).toBe(once);
  });

  it("keeps the line endings of the file", () => {
    const crlf = `import { a } from "a";\r\n\r\nexport const x = 1;\r\n`;
    const next = addImport(crlf, `import { d } from "d";`)!;
    expect(next).toContain(`import { d } from "d";\r\n`);
    expect(next).not.toMatch(/(?<!\r)\n/);
  });
});
