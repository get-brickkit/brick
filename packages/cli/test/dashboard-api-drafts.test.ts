import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  DRAFT_PREFIX,
  forgetDrafts,
  loadDraft,
  loadLanguage,
  saveDraft,
  saveLanguage,
} from "../dashboard/components/api-drafts";

const draft = {
  server: 1,
  values: { "path:id": "x" },
  contentType: "application/json",
  body: "{}",
};

const storage = (): Storage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => void data.delete(key),
    setItem: (key, value) => void data.set(key, value),
  };
};

describe("saved Try it inputs", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  beforeEach(forgetDrafts);
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });
  const use = (value: unknown) =>
    Object.defineProperty(globalThis, "localStorage", {
      value,
      configurable: true,
    });

  it("keeps each operation's inputs apart, under the reference's prefix", () => {
    const local = storage();
    use(local);
    saveDraft("demo post /a", draft);
    saveDraft("demo post /b", { ...draft, body: "[]" });
    expect(loadDraft("demo post /a")).toEqual(draft);
    expect(loadDraft("demo post /b")?.body).toBe("[]");
    expect(loadDraft("demo post /c")).toBeUndefined();
    expect([...local.data.keys()]).toContain(`${DRAFT_PREFIX}demo post /a`);
  });

  it("survives a reload: a fresh page reads what storage holds", () => {
    use(storage());
    saveDraft("op", draft);
    forgetDrafts();
    expect(loadDraft("op")).toEqual(draft);
  });

  it("works from memory when storage is refused", () => {
    use({
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    saveDraft("op", draft);
    expect(loadDraft("op")).toEqual(draft);
    saveLanguage("go");
    expect(loadLanguage()).toBe("go");
  });

  it("reads the newest edit when storage refuses a later write", () => {
    const local = storage();
    use(local);
    saveDraft("op", draft);
    local.setItem = () => {
      throw new Error("quota");
    };
    saveDraft("op", { ...draft, body: "[1]" });
    expect(loadDraft("op")?.body).toBe("[1]");
  });

  it("ignores what is not a saved draft", () => {
    const local = storage();
    use(local);
    local.setItem(`${DRAFT_PREFIX}bad json`, "{nope");
    local.setItem(`${DRAFT_PREFIX}bad shape`, JSON.stringify({ server: "x" }));
    expect(loadDraft("bad json")).toBeUndefined();
    expect(loadDraft("bad shape")).toBeUndefined();
  });
});
