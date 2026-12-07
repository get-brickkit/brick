import { describe, expect, it } from "bun:test";
import { parseHelp } from "../scripts/generate-cli-reference";

describe("parseHelp", () => {
  it("reads the usage, the description, and items with wrapped descriptions", () => {
    const help = parseHelp(
      [
        "Usage: brick db generate [options] [entry]",
        "",
        "Write a SQL migration",
        "",
        "Arguments:",
        "  entry          Application entry file",
        "",
        "Options:",
        "  --out <dir>    Migrations folder (default drizzle,",
        "                 beside brick.config.ts)",
        "  --force",
        "",
        "Examples:",
        "  brick db generate   # one",
      ].join("\n"),
    );
    expect(help.usage).toBe("brick db generate [options] [entry]");
    expect(help.description).toBe("Write a SQL migration");
    expect(help.sections.map((s) => s.title)).toEqual([
      "Arguments",
      "Options",
      "Examples",
    ]);
    expect(help.sections[1]!.items).toEqual([
      {
        term: "--out <dir>",
        description:
          "Migrations folder (default drizzle, beside brick.config.ts)",
      },
      { term: "--force", description: "" },
    ]);
    expect(help.sections[2]!.text).toEqual(["  brick db generate   # one"]);
  });
});
