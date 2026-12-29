import { describe, expect, it, vi } from "vitest";
import {
  filterOpire,
  mapOpireRewards,
  matchesKeywords,
  matchesLanguage,
  OPIRE_REWARDS_URL,
  OpireClient,
} from "../src/opire.js";
import { SourceError, type Bounty } from "../src/types.js";
import { fixture, fixtureFetch, headerOf, jsonResponse, mockFetch } from "./helpers.js";

const raw = fixture<Record<string, unknown>[]>("opire-rewards.json");

describe("mapOpireRewards", () => {
  it("maps the recorded fixture", () => {
    const items = mapOpireRewards(raw);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      title: "c1work",
      repo: "rodrigompy/bugb",
      url: "https://github.com/rodrigompy/bugb/issues/1",
      labels: ["opire"],
      created_at: new Date(1780194646040).toISOString(),
      amount_usd: 100,
      source: "opire",
      languages: [],
    });
    expect(items[1]).toMatchObject({ repo: "radumarias/rencfs", labels: ["opire", "Rust"], amount_usd: 42 });
    expect(items[2]).toMatchObject({ repo: "flowese/UdioWrapper", labels: ["opire", "Python"], amount_usd: 20 });
  });

  it("converts cents to USD", () => {
    const [b] = mapOpireRewards([{ ...raw[0], pendingPrice: { value: 12345, unit: "USD_CENT" } }]);
    expect(b?.amount_usd).toBe(123.45);
    expect(b?.currency_raw).toBeUndefined();
  });

  it("keeps unknown units raw", () => {
    const [b] = mapOpireRewards([{ ...raw[0], pendingPrice: { value: 500, unit: "EUR_CENT" } }]);
    expect(b?.amount_usd).toBeNull();
    expect(b?.currency_raw).toBe("500 EUR_CENT");
  });

  it("skips invalid items and tolerates missing optional fields", () => {
    const items = mapOpireRewards([
      null,
      42,
      { title: "no url", createdAt: 1 },
      { title: "bad date", url: "https://github.com/a/b/issues/1", createdAt: "not a date" },
      {
        title: "minimal",
        url: "https://gitlab.com/x/y/-/issues/3",
        createdAt: "2026-01-02T03:04:05Z",
        pendingPrice: "weird",
        programmingLanguages: [1, 2],
        organization: { name: "org" },
        project: { name: "proj" },
      },
      raw[1],
    ]);
    expect(items.map((i) => i.title)).toEqual(["minimal", "research implementation for Windows"]);
    expect(items[0]).toMatchObject({
      repo: "org/proj",
      labels: ["opire"],
      amount_usd: null,
      created_at: "2026-01-02T03:04:05.000Z",
    });
  });

  it("rejects a non-array payload", () => {
    expect(() => mapOpireRewards({ items: [] })).toThrow("Opire returned an unexpected response");
  });

  it("reads numeric-string createdAt values as epoch milliseconds", () => {
    const ms = 1780194646040;
    const items = mapOpireRewards([
      { title: "epoch string", url: "https://github.com/a/b/issues/1", createdAt: String(ms) },
      { title: "padded epoch", url: "https://github.com/a/b/issues/2", createdAt: `  ${ms}  ` },
      { title: "epoch zero", url: "https://github.com/a/b/issues/3", createdAt: "0" },
      { title: "iso offset", url: "https://github.com/a/b/issues/4", createdAt: "2026-01-02T03:04:05+02:00" },
    ]);
    expect(items.map((i) => i.created_at)).toEqual([
      new Date(ms).toISOString(),
      new Date(ms).toISOString(),
      "1970-01-01T00:00:00.000Z",
      "2026-01-02T01:04:05.000Z",
    ]);
  });

  it("drops empty or out-of-range dates and malformed prices", () => {
    const items = mapOpireRewards([
      { title: "empty date", url: "https://github.com/a/b/issues/1", createdAt: "" },
      { title: "overflow date", url: "https://github.com/a/b/issues/2", createdAt: 9e15 },
      {
        title: "bad price value",
        url: "https://github.com/a/b/issues/3",
        createdAt: 0,
        pendingPrice: { value: "lots", unit: "USD_CENT" },
      },
      {
        title: "zero price",
        url: "https://github.com/a/b/issues/4",
        createdAt: 0,
        pendingPrice: { value: 0, unit: "USD_CENT" },
      },
    ]);
    expect(items.map((i) => i.title)).toEqual(["bad price value", "zero price"]);
    expect(items[0]?.amount_usd).toBeNull();
    expect(items[0]?.currency_raw).toBeUndefined();
    expect(items[1]?.amount_usd).toBe(0);
  });

  it("derives repo from GitHub URL first, then org/project fields", () => {
    const items = mapOpireRewards([
      {
        title: "gh url wins",
        url: "https://github.com/real/repo/issues/1",
        createdAt: 1,
        organization: { name: "org" },
        project: { name: "proj" },
      },
      {
        title: "org and project",
        url: "https://example.com/1",
        createdAt: 1,
        organization: { name: "org" },
        project: { name: "proj" },
      },
      { title: "org only", url: "https://example.com/2", createdAt: 1, organization: { name: "org" } },
      { title: "project only", url: "https://example.com/3", createdAt: 1, project: { name: "proj" } },
      { title: "neither", url: "https://example.com/4", createdAt: 1 },
    ]);
    expect(items.map((i) => i.repo)).toEqual([
      "real/repo",
      "org/proj",
      "org",
      "proj",
      "",
    ]);
  });

  it("falls back to the non-empty organization or project name when the other name is empty", () => {
    const items = mapOpireRewards([
      {
        title: "empty project name",
        url: "https://example.com/1",
        createdAt: 1,
        organization: { name: "acme" },
        project: { name: "" },
      },
      {
        title: "empty org name",
        url: "https://example.com/2",
        createdAt: 1,
        organization: { name: "" },
        project: { name: "tool" },
      },
      {
        title: "both empty",
        url: "https://example.com/3",
        createdAt: 1,
        organization: { name: "" },
        project: { name: "" },
      },
    ]);
    expect(items.map((i) => i.repo)).toEqual(["acme", "tool", ""]);
  });
});

describe("filterOpire", () => {
  const items = mapOpireRewards(raw);

  it("requires every keyword term (case-insensitive) in title, repo or labels", () => {
    expect(filterOpire(items, { keywords: "windows RESEARCH" }).map((i) => i.repo)).toEqual(["radumarias/rencfs"]);
    expect(filterOpire(items, { keywords: "rust" }).map((i) => i.repo)).toEqual(["radumarias/rencfs"]);
    expect(filterOpire(items, { keywords: "udiowrapper" })).toHaveLength(1);
    expect(filterOpire(items, { keywords: "windows python" })).toHaveLength(0);
  });

  it("filters by minimum amount and language", () => {
    expect(filterOpire(items, { min_amount_usd: 40 }).map((i) => i.amount_usd)).toEqual([100, 42]);
    expect(filterOpire(items, { language: "python" }).map((i) => i.repo)).toEqual(["flowese/UdioWrapper"]);
    expect(filterOpire(items, { limit: 1 })).toHaveLength(1);
  });

  it("sorts by amount desc (unknown last), then newest, before applying the limit", () => {
    const at = (title: string, amount_usd: number | null, created_at: string) => ({
      ...items[0]!,
      title,
      url: `https://github.com/o/r/issues/${title}`,
      amount_usd,
      created_at,
    });
    const list = [
      at("new-small", 5, "2026-10-01T00:00:00.000Z"),
      at("old-unknown", null, "2026-01-01T00:00:00.000Z"),
      at("old-big", 500, "2025-01-01T00:00:00.000Z"),
      at("new-big", 500, "2026-06-01T00:00:00.000Z"),
    ];
    expect(filterOpire(list, { limit: 1 }).map((i) => i.title)).toEqual(["new-big"]);
    expect(filterOpire(list, {}).map((i) => i.title)).toEqual(["new-big", "old-big", "new-small", "old-unknown"]);
  });

  it("candidates mode keeps every match, sorted, ignoring min_amount_usd and limit", () => {
    const all = filterOpire(items, { min_amount_usd: 1000, limit: 1 }, { candidates: true });
    expect(all.map((i) => i.amount_usd)).toEqual([100, 42, 20]);
    expect(filterOpire(items, { keywords: "rust", limit: 1 }, { candidates: true })).toHaveLength(1);
  });
});

describe("matchesKeywords / matchesLanguage", () => {
  const b: Bounty = {
    title: "Fix parser crash",
    repo: "acme/tools",
    url: "https://github.com/acme/tools/issues/1",
    labels: ["opire", "Rust"],
    created_at: "2026-01-01T00:00:00.000Z",
    amount_usd: 10,
    source: "opire",
    languages: ["Rust"],
  };

  it("matches terms spread across title, repo and labels", () => {
    expect(matchesKeywords(b, "parser ACME rust")).toBe(true);
    expect(matchesKeywords(b, "parser missingword")).toBe(false);
    expect(matchesKeywords(b, undefined)).toBe(true);
    expect(matchesKeywords(b, "   ")).toBe(true);
  });

  it("matches language case-insensitively with exact names", () => {
    expect(matchesLanguage(b, " rust ")).toBe(true);
    expect(matchesLanguage(b, "rustacean")).toBe(false);
    expect(matchesLanguage(b, undefined)).toBe(true);
    expect(matchesLanguage(b, "  ")).toBe(true);
    expect(matchesLanguage({ ...b, languages: undefined }, "rust")).toBe(false);
    expect(matchesLanguage({ ...b, languages: undefined }, "  ")).toBe(true);
  });

  it("ignores quotes around language filters and treats quote-only filters as unset", () => {
    expect(matchesLanguage(b, '"rust"')).toBe(true);
    expect(matchesLanguage(b, ' " Rust " ')).toBe(true);
    expect(matchesLanguage(b, '""')).toBe(true);
    expect(matchesLanguage({ ...b, languages: undefined }, '""')).toBe(true);
    expect(matchesLanguage(b, '"python"')).toBe(false);
  });
});

describe("OpireClient.search", () => {
  it("fetches the rewards endpoint", async () => {
    const m = fixtureFetch();
    const results = await new OpireClient({ fetch: m.fetch }).search({ keywords: "c1work" });
    expect(m.calls[0]?.url).toBe(OPIRE_REWARDS_URL);
    expect(results.map((r) => r.title)).toEqual(["c1work"]);
  });

  it("passes the candidates option through", async () => {
    const results = await new OpireClient({ fetch: fixtureFetch().fetch }).search(
      { min_amount_usd: 1000, limit: 1 },
      { candidates: true },
    );
    expect(results).toHaveLength(3);
  });

  it("reports invalid JSON and HTTP errors", async () => {
    await expect(
      new OpireClient({ fetch: mockFetch(() => new Response("{not json")).fetch }).search({}),
    ).rejects.toThrow("Opire returned invalid JSON");
    await expect(
      new OpireClient({ fetch: mockFetch(() => jsonResponse({ error: "down" }, 503)).fetch }).search({}),
    ).rejects.toThrow('Opire API error 503: {"error":"down"}');
  });

  it("times out", async () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await expect(new OpireClient({ fetch: hang, timeoutMs: 10 }).search({})).rejects.toThrow(
      "Opire request timed out",
    );
  });

  it("sends JSON accept and user-agent headers", async () => {
    const m = fixtureFetch();
    await new OpireClient({ fetch: m.fetch }).search({});
    expect(headerOf(m.calls[0]?.init, "accept")).toBe("application/json");
    expect(headerOf(m.calls[0]?.init, "user-agent")).toMatch(/^bounty-mcp\/\d+\.\d+\.\d+$/);
  });

  it("formats empty-body HTTP errors without a colon and rejects non-array JSON", async () => {
    await expect(
      new OpireClient({ fetch: mockFetch(() => new Response("", { status: 502 })).fetch }).search({}),
    ).rejects.toThrow(/^Opire API error 502$/);
    await expect(
      new OpireClient({ fetch: mockFetch(() => jsonResponse({ rewards: [] })).fetch }).search({}),
    ).rejects.toThrow("Opire returned an unexpected response (expected a JSON array)");
  });
});

describe("Opire additional schema, filter and client boundaries", () => {
  it("falls back on malformed nested objects and parses signed numeric-string dates", () => {
    const ms = 1780194646040;
    const items = mapOpireRewards([
      {
        title: "bad org name type",
        url: "https://example.com/a",
        createdAt: -1000,
        organization: { name: 42 },
        project: { name: "proj" },
      },
      {
        title: "plus string epoch",
        url: "https://example.com/b",
        createdAt: `+${ms}`,
        pendingPrice: { value: 5000 },
      },
      { title: "string epoch overflow", url: "https://example.com/c", createdAt: "9000000000000000" },
      {
        title: "price unit wrong type",
        url: "https://example.com/d",
        createdAt: 0,
        pendingPrice: { value: 1000, unit: 99 },
      },
      {
        title: "languages mix",
        url: "https://example.com/e",
        createdAt: 0,
        programmingLanguages: ["TypeScript", "Go"],
      },
      { title: 123, url: "https://example.com/f", createdAt: 0 },
      { title: "boolean date", url: "https://example.com/g", createdAt: true },
      {
        title: "org object without name",
        url: "https://example.com/h",
        createdAt: 0,
        organization: {},
        project: { name: "proj" },
      },
      {
        title: "project object without name",
        url: "https://example.com/i",
        createdAt: 0,
        organization: { name: "acme" },
        project: {},
      },
    ]);

    expect(items.map((i) => i.title)).toEqual([
      "bad org name type",
      "plus string epoch",
      "price unit wrong type",
      "languages mix",
      "org object without name",
      "project object without name",
    ]);
    expect(items[0]).toMatchObject({
      repo: "proj",
      created_at: new Date(-1000).toISOString(),
      amount_usd: null,
      labels: ["opire"],
    });
    expect(items[1]).toMatchObject({
      repo: "",
      created_at: new Date(ms).toISOString(),
      amount_usd: null,
    });
    expect(items[1]?.currency_raw).toBeUndefined();
    expect(items[2]).toMatchObject({ amount_usd: null, created_at: new Date(0).toISOString() });
    expect(items[2]?.currency_raw).toBeUndefined();
    expect(items[3]).toMatchObject({ labels: ["opire", "TypeScript", "Go"], languages: ["TypeScript", "Go"] });
    expect(items[4]?.repo).toBe("proj");
    expect(items[5]?.repo).toBe("acme");
  });

  it("rejects all non-array payloads with a SourceError", () => {
    for (const bad of [null, undefined, "[]", 42, { length: 0 }]) {
      expect(() => mapOpireRewards(bad)).toThrow(SourceError);
      expect(() => mapOpireRewards(bad)).toThrow("Opire returned an unexpected response (expected a JSON array)");
    }
  });

  it("matches keywords only in title, repo and labels, independent of term order", () => {
    const b: Bounty = {
      title: "Fix crash",
      repo: "acme/lib",
      url: "https://example.com/1",
      labels: ["opire", "help wanted"],
      created_at: "2026-01-01T00:00:00.000Z",
      amount_usd: 10,
      source: "opire",
      languages: ["Rust"],
    };
    expect(matchesKeywords(b, "wanted help")).toBe(true);
    expect(matchesKeywords(b, "help wanted acme")).toBe(true);
    expect(matchesKeywords(b, "help missing")).toBe(false);
    expect(matchesKeywords(b, "lib")).toBe(true);
    expect(matchesKeywords(b, "")).toBe(true);
    expect(matchesKeywords({ ...b, labels: ["opire"] }, "rust")).toBe(false);
  });

  it("matches exact language names across multiple languages and filters accordingly", () => {
    const base = mapOpireRewards(raw)[0]!;
    const b: Bounty = { ...base, languages: ["TypeScript", "JavaScript"], labels: ["opire"] };
    expect(matchesLanguage(b, "javascript")).toBe(true);
    expect(matchesLanguage(b, "Java")).toBe(false);
    expect(matchesLanguage(b, ' "TypeScript" ')).toBe(true);

    const g1: Bounty = { ...base, title: "go one", amount_usd: 10, languages: ["Go"], labels: ["opire"] };
    const g2: Bounty = { ...base, title: "go tools", amount_usd: 100, languages: ["Go Tools"], labels: ["opire"] };
    const filtered = filterOpire([g1, g2], { language: "go" });
    expect(filtered.map((i) => i.amount_usd)).toEqual([10]);
  });

  it("applies exact min_amount_usd boundaries and clamps invalid limits via filterOpire", () => {
    const items = mapOpireRewards(raw);
    expect(filterOpire(items, { min_amount_usd: 42 }).map((i) => i.amount_usd)).toEqual([100, 42]);
    expect(filterOpire(items, { limit: 0 }).map((i) => i.amount_usd)).toEqual([100]);
    expect(filterOpire(items, { limit: Number.NaN })).toHaveLength(3);

    const zeroItem: Bounty = { ...items[0]!, title: "zero", amount_usd: 0 };
    expect(filterOpire([zeroItem, ...items], { min_amount_usd: 0 }).map((i) => i.amount_usd)).toEqual([
      100, 42, 20, 0,
    ]);
    expect(filterOpire([zeroItem, ...items], { min_amount_usd: 1 }).map((i) => i.amount_usd)).toEqual([100, 42, 20]);
  });

  it("uses global fetch by default and sends GET with JSON headers", async () => {
    const fakeFetch = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(raw));
    vi.stubGlobal("fetch", fakeFetch);
    try {
      const results = await new OpireClient().search({ keywords: "rencfs" });
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      const [url, init] = fakeFetch.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(OPIRE_REWARDS_URL);
      expect(init?.method).toBe("GET");
      expect(headerOf(init, "accept")).toBe("application/json");
      expect(results.map((r) => r.repo)).toEqual(["radumarias/rencfs"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("trims and truncates error snippets and handles whitespace-only bodies", async () => {
    const err1 = await new OpireClient({
      fetch: mockFetch(() => new Response("   broken upstream   ", { status: 500 })).fetch,
    })
      .search({})
      .catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(SourceError);
    expect((err1 as Error).message).toBe("Opire API error 500: broken upstream");

    const err2 = await new OpireClient({
      fetch: mockFetch(() => new Response("e".repeat(250), { status: 502 })).fetch,
    })
      .search({})
      .catch((e: unknown) => e);
    expect((err2 as Error).message).toBe(`Opire API error 502: ${"e".repeat(200)}`);

    const err3 = await new OpireClient({
      fetch: mockFetch(() => new Response("  \n  ", { status: 503 })).fetch,
    })
      .search({})
      .catch((e: unknown) => e);
    expect((err3 as Error).message).toBe("Opire API error 503");
  });

  it("rejects a null JSON body on a successful HTTP response", async () => {
    await expect(
      new OpireClient({
        fetch: mockFetch(() => new Response("null", { status: 200, headers: { "content-type": "application/json" } }))
          .fetch,
      }).search({}),
    ).rejects.toThrow("Opire returned an unexpected response (expected a JSON array)");
  });
});
