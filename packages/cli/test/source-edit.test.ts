import { describe, expect, it } from "bun:test";
import { addImport, addToCall } from "../src/source-edit";

const brick = (body: string) =>
  `import { brick } from "@brickkit/core";\n\nexport default brick(${body});\n`;
const services = (source: string, item = "billing") =>
  addToCall(source, "brick", ["services"], item, "array");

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
        "brick",
        ["events", "listeners"],
        "hear",
        "array",
      ),
    ).toContain("services: [], events: { listeners: [hear] }");
    expect(
      addToCall(
        brick("{ events: { schedules: [a] } }"),
        "brick",
        ["events", "listeners"],
        "hear",
        "array",
      ),
    ).toContain("events: { schedules: [a], listeners: [hear] }");
  });

  it("adds a property to an object", () => {
    const source = `const database = defineDatabase({ sqlite: ":memory:", tables: { a } });`;
    expect(
      addToCall(source, "defineDatabase", ["tables"], "b: bTable", "object"),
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
        "brick",
        ["events", "listeners"],
        "x",
        "array",
      ),
    ).toBeUndefined();
  });

  it("gives up when the edit would not parse", () => {
    expect(services(brick("{ services: [orders // last\n] }"))).toBeUndefined();
  });
});

describe("addImport", () => {
  it("goes after the last import, including multi-line and side-effect ones", () => {
    const source = `import { a } from "a";\nimport {\n  b,\n  c,\n} from "b";\nimport "../side";\n\nexport const x = 1;\n`;
    expect(addImport(source, `import { d } from "d";`)).toContain(
      `import "../side";\nimport { d } from "d";\n\nexport`,
    );
  });

  it("goes first in a file with no import, and is not repeated", () => {
    expect(addImport("export const x = 1;\n", `import { d } from "d";`)).toBe(
      `import { d } from "d";\nexport const x = 1;\n`,
    );
    const once = addImport("", `import { d } from "d";`);
    expect(addImport(once, `import { d } from "d";`)).toBe(once);
  });
});
