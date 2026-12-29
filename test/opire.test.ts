import { describe, expect, it } from "vitest";
import {
  filterOpire,
  mapOpireRewards,
  matchesKeywords,
  matchesLanguage,
  OPIRE_REWARDS_URL,
  OpireClient,
} from "../src/opire.js";
import type { Bounty } from "../src/types.js";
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
