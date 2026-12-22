import { describe, expect, it } from "bun:test";
import * as Brick from "../src";

const token = "0123456789abcdef-secret";

describe("Brick.App({ dashboard })", () => {
  const services = () => [Brick.Service("pages", {})];

  it("records the dashboard on the app definition, and turns telemetry on with it", () => {
    expect(
      Brick.App({ services: services() }).definition.dashboard,
    ).toBeUndefined();
    expect(Brick.App({ services: services() }).definition.telemetry).toBe(
      false,
    );
    const { definition } = Brick.App({
      services: services(),
      dashboard: {
        port: 9500,
        host: " 0.0.0.0 ",
        historyDays: 7,
        inspector: true,
        mcp: true,
      },
    });
    expect(definition.dashboard).toEqual({
      port: 9500,
      host: "0.0.0.0",
      historyDays: 7,
      inspector: true,
      mcp: true,
    });
    expect(definition.telemetry).toBe(true);
    expect(Object.isFrozen(definition.dashboard)).toBe(true);
  });

  it("keeps the secrets out of what logging the definition prints", () => {
    const authorize = () => true;
    const { definition } = Brick.App({
      services: services(),
      dashboard: { auth: { token: [token], authorize } },
    });
    // Reachable for the server that uses them...
    expect(definition.dashboard?.auth?.token).toEqual([token]);
    expect(definition.dashboard?.auth?.authorize).toBe(authorize);
    // ...but not among the fields that are printed or serialized.
    expect(JSON.stringify(definition.dashboard)).not.toContain(token);
    expect(Bun.inspect(definition.dashboard)).not.toContain(token);
    expect(Object.keys(definition.dashboard!)).not.toContain("auth");
  });

  it("accepts a single token or an authorize function alone", () => {
    expect(
      Brick.App({ services: services(), dashboard: { auth: { token } } })
        .definition.dashboard?.auth?.token,
    ).toEqual([token]);
    expect(
      Brick.App({
        services: services(),
        dashboard: { auth: { authorize: () => false } },
      }).definition.dashboard?.auth?.authorize,
    ).toBeFunction();
  });

  it("refuses settings that cannot work", () => {
    const build = (dashboard: object) => () =>
      Brick.App({ services: services(), dashboard });
    expect(build({ port: 0 })).toThrow(
      /port must be an integer from 1 to 65535/,
    );
    expect(build({ port: 70000 })).toThrow(/port/);
    expect(build({ port: 94.5 })).toThrow(/port/);
    expect(build({ host: " " })).toThrow(/host must be an address/);
    expect(build({ historyDays: -1 })).toThrow(/historyDays/);
    expect(build({ historyDays: 1.5 })).toThrow(/historyDays/);
    expect(build({ inspector: "yes" })).toThrow(/inspector must be true/);
    expect(build({ mcp: "yes" })).toThrow(/mcp must be true/);
    expect(build({ auth: { token: "short" } })).toThrow(
      /at least 16 characters/,
    );
    expect(build({ auth: { token: [token, "short"] } })).toThrow(
      /at least 16 characters/,
    );
    expect(build({ auth: null })).toThrow(/auth must be an object/);
    expect(build({ auth: { token: 42 } })).toThrow(
      /token must be a string or an array/,
    );
    expect(build({ auth: {} })).toThrow(/needs a token or an authorize/);
    expect(build({ auth: { token: [] } })).toThrow(
      /needs a token or an authorize/,
    );
    expect(build({ auth: { authorize: "yes" } })).toThrow(
      /authorize must be a function/,
    );
  });
  it("keeps peers and their tokens, hidden like auth, and checks each", () => {
    const peer = { name: "india", url: "https://brick-in.example.com/", token };
    const { definition } = Brick.App({
      services: services(),
      dashboard: {
        name: "us",
        historyDays: 30,
        peers: [peer],
        peerSyncMinutes: 2,
      },
    });
    expect(definition.dashboard?.name).toBe("us");
    expect(definition.dashboard?.peerSyncMinutes).toBe(2);
    expect(definition.dashboard?.peers).toEqual([
      { name: "india", url: "https://brick-in.example.com", token },
    ]);
    expect(JSON.stringify(definition.dashboard)).not.toContain(token);
    const build = (dashboard: object) => () =>
      Brick.App({
        services: services(),
        dashboard: { historyDays: 30, ...dashboard } as never,
      });
    expect(build({ historyDays: 0, peers: [peer] })).toThrow(/historyDays/);
    expect(build({ peers: [peer], peerSyncMinutes: 0 })).toThrow(
      /peerSyncMinutes/,
    );
    expect(build({ peers: [peer], peerSyncMinutes: Infinity })).toThrow(
      /peerSyncMinutes/,
    );
    expect(build({ peers: [{ ...peer, name: "a b" }] })).toThrow(/name/);
    expect(build({ peers: [{ ...peer, name: "local" }] })).toThrow(
      /another instance/,
    );
    expect(build({ peers: [peer, peer] })).toThrow(/another instance/);
    expect(build({ peers: [{ ...peer, url: "brick-in" }] })).toThrow(/url/);
    expect(build({ peers: [{ ...peer, url: "ftp://x.example" }] })).toThrow(
      /http or https/,
    );
    expect(build({ peers: [{ ...peer, token: "short" }] })).toThrow(/token/);
    expect(build({ name: 123 })).toThrow(/name/);
  });
});
