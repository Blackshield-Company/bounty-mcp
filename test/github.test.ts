import { describe, expect, it, vi } from "vitest";
import {
  BOUNTY_LABEL_QUALIFIER,
  buildGithubQuery,
  buildGithubUrl,
  clampLimit,
  githubErrorMessage,
  GITHUB_MAX_PER_PAGE,
  GithubClient,
  isPrivateItem,
  isRateLimitResponse,
  mapGithubItem,
  perPageFor,
  rateLimitResetAt,
} from "../src/github.js";
import { RateLimiter } from "../src/ratelimit.js";
import { SourceError } from "../src/types.js";
import { fixtureFetch, fixtureText, headerOf, jsonResponse, mockFetch } from "./helpers.js";

const NOW = Date.parse("2026-10-24T12:00:00Z");

describe("query building", () => {
  it("includes both bounty labels in one OR qualifier", () => {
    expect(BOUNTY_LABEL_QUALIFIER).toBe('label:bounty,"💎 Bounty"');
    expect(buildGithubQuery({})).toBe('is:issue is:open is:public label:bounty,"💎 Bounty"');
  });

  it("adds language and keywords", () => {
    expect(buildGithubQuery({ language: "Rust", keywords: "  wasm parser " })).toBe(
      'is:issue is:open is:public label:bounty,"💎 Bounty" language:Rust wasm parser',
    );
    expect(buildGithubQuery({ language: "Jupyter Notebook" })).toContain('language:"Jupyter Notebook"');
  });

  it("builds the URL with sort, order and per_page", () => {
    const u = new URL(buildGithubUrl({ language: "Go", limit: 10 }));
    expect(u.origin + u.pathname).toBe("https://api.github.com/search/issues");
    expect(u.searchParams.get("q")).toBe('is:issue is:open is:public label:bounty,"💎 Bounty" language:Go');
    expect(u.searchParams.get("sort")).toBe("created");
    expect(u.searchParams.get("order")).toBe("desc");
    expect(u.searchParams.get("per_page")).toBe("10");
    expect(new URL(buildGithubUrl({ limit: 10 }, 100)).searchParams.get("per_page")).toBe("100");
  });

  it("keeps is:public even when keywords try to widen the search", () => {
    expect(buildGithubQuery({ keywords: "is:private" })).toContain("is:public");
  });

  it("over-fetches when filtering by amount", () => {
    expect(perPageFor({ limit: 20 })).toBe(20);
    expect(perPageFor({ limit: 20, min_amount_usd: 50 })).toBe(40);
    expect(perPageFor({ limit: 50, min_amount_usd: 50 })).toBe(100);
    expect(perPageFor({ limit: 45, min_amount_usd: 1 })).toBe(90);
    expect(perPageFor({ limit: 50, min_amount_usd: 0 })).toBe(50);
    expect(perPageFor({})).toBe(20);
    expect(perPageFor({ limit: 500 })).toBe(50);
  });

  it("clamps limits to 1-50 and defaults non-finite values to 20", () => {
    expect(clampLimit(undefined)).toBe(20);
    expect(clampLimit(Number.NaN)).toBe(20);
    expect(clampLimit(Number.POSITIVE_INFINITY)).toBe(20);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(-10)).toBe(1);
    expect(clampLimit(3.9)).toBe(3);
    expect(clampLimit(1)).toBe(1);
    expect(clampLimit(50)).toBe(50);
    expect(clampLimit(1_000)).toBe(50);
  });

  it("skips empty or quote-only languages and strips embedded quotes", () => {
    expect(buildGithubQuery({ language: "   " })).not.toContain("language:");
    expect(buildGithubQuery({ language: '""' })).not.toContain("language:");
    expect(buildGithubQuery({ language: ' "C++" ' })).toContain("language:C++");
    expect(buildGithubQuery({ language: 'my "lang" name' })).toContain('language:"my lang name"');
  });
});

describe("mapping", () => {
  const items = (JSON.parse(fixtureText("github-search.json")) as { items: Record<string, unknown>[] }).items;

  it("maps the recorded fixture", () => {
    const [a, b, c] = items.map((i) => mapGithubItem(i));
    expect(a).toEqual({
      title: "[Bounty] USDC-quoted pairs not having the correct marketcap displayed in tools",
      repo: "zhangjiayang6835-cyber/bounty-plaza",
      url: "https://github.com/zhangjiayang6835-cyber/bounty-plaza/issues/4107",
      labels: ["bounty", "real"],
      created_at: "2026-10-23T20:20:52Z",
      amount_usd: 100,
      source: "github",
    });
    expect(b?.repo).toBe("blake-guthrie/GLASS");
    expect(b?.amount_usd).toBe(100);
    expect(c?.repo).toBe("XHToken/Spark-X2.6");
    expect(c?.labels).toContain("reward");
    expect(c?.amount_usd).toBeNull();
  });

  it("falls back to html_url for the repo and skips malformed items", () => {
    const m = mapGithubItem({ title: "t", html_url: "https://github.com/o/r/issues/2", labels: ["$40"] });
    expect(m?.repo).toBe("o/r");
    expect(m?.amount_usd).toBe(40);
    expect(mapGithubItem({ title: 1 })).toBeNull();
  });

  it("records the requested language", () => {
    expect(mapGithubItem(items[0]!, "TypeScript")?.languages).toEqual(["TypeScript"]);
    expect(mapGithubItem(items[0]!, "   ")?.languages).toBeUndefined();
  });

  it("normalizes quoted languages and leaves quote-only languages unset", () => {
    expect(mapGithubItem(items[0]!, ' "C++" ')?.languages).toEqual(["C++"]);
    expect(mapGithubItem(items[0]!, 'my "lang" name')?.languages).toEqual(["my lang name"]);
    expect(mapGithubItem(items[0]!, '""')?.languages).toBeUndefined();
  });

  it("normalizes labels, repo fallback and missing fields", () => {
    const m = mapGithubItem({
      title: "t",
      html_url: "https://github.com/html-owner/html-repo/issues/5",
      repository_url: "https://api.github.com/repos/api-owner/api-repo",
      labels: [{ name: "bounty" }, "bug", { name: 5 }, null],
      body: 123,
      created_at: null,
    });
    expect(m).toMatchObject({
      repo: "api-owner/api-repo",
      labels: ["bounty", "bug"],
      created_at: "",
      amount_usd: null,
    });

    const fallback = mapGithubItem({
      title: "t",
      html_url: "https://github.com/html-owner/html-repo/issues/5",
      repository_url: "not a url",
      labels: "bounty",
    });
    expect(fallback?.repo).toBe("html-owner/html-repo");
    expect(fallback?.labels).toEqual([]);
    expect(mapGithubItem({ html_url: "https://github.com/o/r/issues/1" })).toBeNull();
  });

  it("handles malformed repository visibility metadata conservatively", () => {
    expect(isPrivateItem({ repository: null })).toBe(false);
    expect(isPrivateItem({ repository: "private" })).toBe(false);
    expect(isPrivateItem({ repository: { visibility: "public" } })).toBe(false);
    expect(isPrivateItem({ repository: { visibility: "internal" } })).toBe(true);
  });
});

describe("GithubClient.search", () => {
  it("returns mapped fixture results with the right headers", async () => {
    const m = fixtureFetch();
    const results = await new GithubClient({ fetch: m.fetch }).search({ limit: 2 });
    expect(results).toHaveLength(2);
    expect(m.calls).toHaveLength(1);
    const init = m.calls[0]!.init;
    expect(headerOf(init, "accept")).toBe("application/vnd.github+json");
    expect(headerOf(init, "x-github-api-version")).toBe("2022-11-28");
    expect(headerOf(init, "user-agent")).toMatch(/^bounty-mcp\/\d+\.\d+\.\d+$/);
    expect(headerOf(init, "authorization")).toBeNull();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends Authorization only when a token is set", async () => {
    const m = fixtureFetch();
    await new GithubClient({ fetch: m.fetch, token: "ghp_test" }).search({});
    expect(headerOf(m.calls[0]!.init, "authorization")).toBe("Bearer ghp_test");
    const empty = fixtureFetch();
    await new GithubClient({ fetch: empty.fetch, token: "" }).search({});
    expect(headerOf(empty.calls[0]!.init, "authorization")).toBeNull();
  });

  it("applies min_amount_usd client-side", async () => {
    const results = await new GithubClient({ fetch: fixtureFetch().fetch }).search({ min_amount_usd: 50 });
    expect(results.map((r) => r.amount_usd)).toEqual([100, 100]);
    const none = await new GithubClient({ fetch: fixtureFetch().fetch }).search({ min_amount_usd: 500 });
    expect(none).toEqual([]);
  });

  it("reports a 403 rate limit with the reset time and token hint", async () => {
    const reset = Math.floor(NOW / 1000) + 42;
    const m = mockFetch(() =>
      jsonResponse({ message: "API rate limit exceeded for 1.2.3.4." }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(reset),
      }),
    );
    await expect(new GithubClient({ fetch: m.fetch, now: () => NOW }).search({})).rejects.toThrow(
      `GitHub rate limit hit; resets at ${new Date(reset * 1000).toISOString()}; set GITHUB_TOKEN to raise the limit`,
    );
  });

  it("reports a 429 using retry-after", async () => {
    const m = mockFetch(() => jsonResponse({ message: "slow down" }, 429, { "retry-after": "30" }));
    await expect(new GithubClient({ fetch: m.fetch, now: () => NOW }).search({})).rejects.toThrow(
      `GitHub rate limit hit; resets at ${new Date(NOW + 30_000).toISOString()}`,
    );
  });

  it("drops the token hint when already authenticated", async () => {
    const m = mockFetch(() => jsonResponse({ message: "rate limit" }, 429));
    const err = await new GithubClient({ fetch: m.fetch, token: "t" }).search({}).catch((e: Error) => e);
    expect(String(err)).toContain("GitHub rate limit hit; resets at an unknown time");
    expect(String(err)).not.toContain("set GITHUB_TOKEN");
  });

  it("distinguishes a 403 that is not a rate limit", async () => {
    const m = mockFetch(() =>
      jsonResponse({ message: "Resource not accessible by personal access token" }, 403, {
        "x-ratelimit-remaining": "25",
      }),
    );
    const err = await new GithubClient({ fetch: m.fetch, token: "bad" }).search({}).catch((e: Error) => e);
    expect(String(err)).toContain("GitHub refused the request (403): Resource not accessible");
    expect(String(err)).toContain("check that GITHUB_TOKEN is valid");
    expect(String(err)).not.toContain("rate limit hit");
  });

  it("reports 401 as a bad token", async () => {
    const m = mockFetch(() => jsonResponse({ message: "Bad credentials" }, 401));
    await expect(new GithubClient({ fetch: m.fetch, token: "bad" }).search({})).rejects.toThrow(
      "GitHub rejected the credentials (401): Bad credentials; GITHUB_TOKEN is invalid or expired",
    );
  });

  it("reports 422 as a bad query", async () => {
    const m = mockFetch(() =>
      jsonResponse(
        { message: "Validation Failed", errors: [{ message: "The listed users cannot be searched" }] },
        422,
      ),
    );
    await expect(new GithubClient({ fetch: m.fetch }).search({ keywords: "user:nobody" })).rejects.toThrow(
      "GitHub rejected the search query (422): Validation Failed: The listed users cannot be searched",
    );
  });

  it("reports other errors, invalid JSON and network failures", async () => {
    await expect(
      new GithubClient({ fetch: mockFetch(() => new Response("oops", { status: 502 })).fetch }).search({}),
    ).rejects.toThrow("GitHub API error 502: oops");
    await expect(
      new GithubClient({ fetch: mockFetch(() => new Response("<html>")).fetch }).search({}),
    ).rejects.toThrow("GitHub returned invalid JSON");
    await expect(
      new GithubClient({
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      }).search({}),
    ).rejects.toThrow("GitHub request failed: fetch failed");
  });

  it("times out via AbortController", async () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await expect(new GithubClient({ fetch: hang, timeoutMs: 20 }).search({})).rejects.toThrow(
      "GitHub request timed out after 0s",
    );
  });

  it("fails fast when the client-side limiter is full", async () => {
    const m = fixtureFetch();
    const limiter = new RateLimiter({ limit: 1, now: () => NOW });
    const client = new GithubClient({ fetch: m.fetch, limiter });
    await client.search({});
    await expect(client.search({})).rejects.toThrow("rate limit: retry in 60s");
    expect(m.calls).toHaveLength(1);
  });

  it("drops items whose repository is flagged private", async () => {
    const item = (n: number, repository?: unknown) => ({
      title: `issue ${n}`,
      html_url: `https://github.com/o/r/issues/${n}`,
      labels: ["bounty"],
      repository,
    });
    const m = mockFetch(() =>
      jsonResponse({
        items: [
          item(1),
          item(2, { private: true }),
          item(3, { private: false, visibility: "public" }),
          item(4, { visibility: "private" }),
          item(5, { visibility: "internal" }),
        ],
      }),
    );
    const results = await new GithubClient({ fetch: m.fetch }).search({});
    expect(results.map((r) => r.title)).toEqual(["issue 1", "issue 3"]);
    expect(isPrivateItem({ repository: { private: true } })).toBe(true);
    expect(isPrivateItem({})).toBe(false);
  });

  it("candidates mode fetches a full page and skips the amount filter and limit", async () => {
    const m = fixtureFetch();
    const results = await new GithubClient({ fetch: m.fetch }).search(
      { limit: 1, min_amount_usd: 500 },
      { candidates: true },
    );
    expect(new URL(m.calls[0]!.url).searchParams.get("per_page")).toBe(String(GITHUB_MAX_PER_PAGE));
    expect(results.map((r) => r.amount_usd)).toEqual([100, 100, null]);
  });

  it("defaults the limiter to 10/min without a token and 25/min with one", () => {
    expect(new GithubClient({}).limiter.limit).toBe(10);
    expect(new GithubClient({ token: "t" }).limiter.limit).toBe(25);
  });

  it("rejects unexpected JSON payloads and skips non-object items", async () => {
    for (const payload of [null, 42, "str", [], {}, { items: null }]) {
      const client = new GithubClient({
        fetch: mockFetch(() => new Response(JSON.stringify(payload), { status: 200 })).fetch,
      });
      await expect(client.search({})).rejects.toThrow(
        "GitHub returned an unexpected response (no items array)",
      );
    }
    const m = mockFetch(() =>
      jsonResponse({
        items: [null, 42, "str", {}, { title: "ok", html_url: "https://github.com/o/r/issues/1" }],
      }),
    );
    const results = await new GithubClient({ fetch: m.fetch }).search({});
    expect(results.map((r) => r.title)).toEqual(["ok"]);
  });

  it("does not throw RangeError or lock cooldown on out-of-range rate-limit headers", async () => {
    let fail = true;
    const m = mockFetch(() =>
      fail
        ? jsonResponse({ message: "slow down" }, 429, { "retry-after": "99999999999999999999" })
        : jsonResponse(fixtureText("github-search.json")),
    );
    const client = new GithubClient({ fetch: m.fetch, now: () => NOW });
    const err = await client.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toContain("resets at an unknown time");

    fail = false;
    await expect(client.search({})).resolves.toHaveLength(3);
    expect(m.calls).toHaveLength(2);
  });

  it("ignores cooldown when reset time is already in the past", async () => {
    const pastReset = Math.floor(NOW / 1000) - 10;
    const m = mockFetch(() =>
      jsonResponse({ message: "rate limit" }, 429, { "x-ratelimit-reset": String(pastReset) }),
    );
    const client = new GithubClient({ fetch: m.fetch, now: () => NOW });
    await expect(client.search({})).rejects.toThrow("GitHub rate limit hit");
    await expect(client.search({})).rejects.toThrow("GitHub rate limit hit");
    expect(m.calls).toHaveLength(2);
  });
});

describe("rateLimitResetAt", () => {
  const h = (init: Record<string, string>) => new Headers(init);

  it("reads Retry-After as delta-seconds", () => {
    expect(rateLimitResetAt(h({ "retry-after": "30" }), NOW)).toBe(NOW + 30_000);
    expect(rateLimitResetAt(h({ "retry-after": " 0 " }), NOW)).toBe(NOW);
  });

  it("reads Retry-After as an HTTP-date", () => {
    const at = NOW + 120_000;
    expect(rateLimitResetAt(h({ "retry-after": new Date(at).toUTCString() }), NOW)).toBe(at);
  });

  it("falls back to x-ratelimit-reset epoch seconds", () => {
    expect(rateLimitResetAt(h({ "x-ratelimit-reset": "1800000000" }), NOW)).toBe(1_800_000_000_000);
    expect(rateLimitResetAt(h({ "retry-after": "soon", "x-ratelimit-reset": "1800000000" }), NOW)).toBe(
      1_800_000_000_000,
    );
  });

  it("returns null when nothing usable is present", () => {
    expect(rateLimitResetAt(h({}), NOW)).toBeNull();
    expect(rateLimitResetAt(h({ "retry-after": "soon", "x-ratelimit-reset": "x" }), NOW)).toBeNull();
  });

  it("prefers an HTTP-date retry-after over x-ratelimit-reset", () => {
    const at = NOW + 60_000;
    expect(
      rateLimitResetAt(h({ "retry-after": new Date(at).toUTCString(), "x-ratelimit-reset": "1800000000" }), NOW),
    ).toBe(at);
  });

  it("ignores out-of-range timestamps and falls back to x-ratelimit-reset", () => {
    expect(rateLimitResetAt(h({ "retry-after": "9".repeat(40), "x-ratelimit-reset": "1800000000" }), NOW)).toBe(
      1_800_000_000_000,
    );
    expect(rateLimitResetAt(h({ "x-ratelimit-reset": "9".repeat(40) }), NOW)).toBeNull();
  });
});

describe("githubErrorMessage and isRateLimitResponse", () => {
  const h = (init: Record<string, string> = {}) => new Headers(init);

  it("classifies 403 rate limits by remaining, retry-after or body message", () => {
    expect(isRateLimitResponse(429, h(), "")).toBe(true);
    expect(isRateLimitResponse(403, h({ "retry-after": "10", "x-ratelimit-remaining": "5" }), "{}")).toBe(true);
    expect(
      isRateLimitResponse(
        403,
        h(),
        JSON.stringify({ message: "Forbidden", errors: [{ message: "API rate limit exceeded" }] }),
      ),
    ).toBe(true);
    expect(isRateLimitResponse(403, h({ "x-ratelimit-remaining": "5" }), '{"message":"Forbidden"}')).toBe(false);
    expect(isRateLimitResponse(500, h({ "retry-after": "10" }), "oops")).toBe(false);
  });

  it("formats status-specific details without dangling separators", () => {
    expect(githubErrorMessage(401, h(), "{}", false, NOW)).toBe(
      "GitHub rejected the credentials (401); GITHUB_TOKEN is invalid or expired",
    );
    expect(githubErrorMessage(403, h(), "Forbidden", false, NOW)).toBe(
      "GitHub refused the request (403): Forbidden",
    );
    expect(githubErrorMessage(403, h(), "Forbidden", true, NOW)).toContain("check that GITHUB_TOKEN");
    expect(githubErrorMessage(500, h(), '{"message":123}', false, NOW)).toBe("GitHub API error 500");
    expect(githubErrorMessage(422, h(), '{"errors":[null,"x",{"message":1}]}', false, NOW)).toBe(
      "GitHub rejected the search query (422); check the language and keywords",
    );
  });
});

describe("GitHub upstream cooldown", () => {
  function setup(first: Response) {
    let t = NOW;
    let calls = 0;
    const m = mockFetch(() => (calls++ === 0 ? first : jsonResponse(fixtureText("github-search.json"))));
    const client = new GithubClient({ fetch: m.fetch, now: () => t });
    return { m, client, advance: (ms: number) => (t += ms) };
  }

  it("fails fast locally until retry-after expires, then retries", async () => {
    const { m, client, advance } = setup(jsonResponse({ message: "slow down" }, 429, { "retry-after": "30" }));
    const resetIso = new Date(NOW + 30_000).toISOString();
    await expect(client.search({})).rejects.toThrow(`GitHub rate limit hit; resets at ${resetIso}`);
    const remaining = client.limiter.remaining();
    advance(10_000);
    await expect(client.search({})).rejects.toThrow(
      `GitHub rate limit hit; resets at ${resetIso}; set GITHUB_TOKEN to raise the limit (cooling down, request not sent)`,
    );
    expect(m.calls).toHaveLength(1);
    expect(client.limiter.remaining()).toBe(remaining);
    advance(20_000);
    await expect(client.search({})).resolves.toHaveLength(3);
    expect(m.calls).toHaveLength(2);
  });

  it("uses an HTTP-date Retry-After", async () => {
    const at = NOW + 90_000;
    const { m, client, advance } = setup(
      jsonResponse({ message: "API rate limit exceeded" }, 403, { "retry-after": new Date(at).toUTCString() }),
    );
    await expect(client.search({})).rejects.toThrow(`resets at ${new Date(at).toISOString()}`);
    advance(89_000);
    await expect(client.search({})).rejects.toThrow("cooling down, request not sent");
    advance(1_000);
    await client.search({});
    expect(m.calls).toHaveLength(2);
  });

  it("uses x-ratelimit-reset on a 403", async () => {
    const reset = Math.floor(NOW / 1000) + 45;
    const { m, client, advance } = setup(
      jsonResponse({ message: "API rate limit exceeded" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(reset),
      }),
    );
    await expect(client.search({})).rejects.toThrow("GitHub rate limit hit");
    advance(44_000);
    await expect(client.search({})).rejects.toThrow("cooling down");
    advance(1_000);
    await client.search({});
    expect(m.calls).toHaveLength(2);
  });

  it("does not cool down without a reset time or on other errors", async () => {
    const unknown = setup(jsonResponse({ message: "rate limit" }, 429));
    await expect(unknown.client.search({})).rejects.toThrow("resets at an unknown time");
    await unknown.client.search({});
    expect(unknown.m.calls).toHaveLength(2);

    const other = setup(jsonResponse({ message: "Bad credentials" }, 401, { "retry-after": "60" }));
    await expect(other.client.search({})).rejects.toThrow("401");
    await other.client.search({});
    expect(other.m.calls).toHaveLength(2);
  });
});

describe("GitHub additional boundaries and fallbacks", () => {
  const h = (init: Record<string, string> = {}) => new Headers(init);

  it("uses the global fetch implementation when no fetch option is given", async () => {
    const fakeFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({
        items: [
          { title: "cheap $20", html_url: "https://github.com/o/r/issues/1", labels: ["bounty"] },
          { title: "dear $80", html_url: "https://github.com/o/r/issues/2", labels: ["bounty"] },
        ],
      }),
    );
    vi.stubGlobal("fetch", fakeFetch);
    try {
      const client = new GithubClient({ now: () => NOW });
      const results = await client.search({ limit: 3, min_amount_usd: 50 });
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      const [url, init] = fakeFetch.mock.calls[0] as unknown as [string, RequestInit];
      expect(new URL(url).origin + new URL(url).pathname).toBe("https://api.github.com/search/issues");
      expect(new URL(url).searchParams.get("per_page")).toBe("6");
      expect((init as RequestInit | undefined)?.method).toBe("GET");
      expect(headerOf(init, "authorization")).toBeNull();
      expect(results.map((r) => r.amount_usd)).toEqual([80]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("round-trips special characters in keywords and handles negative minimum over-fetch", () => {
    const p = { language: "C++", keywords: 'foo & bar + "baz" 100%', limit: 7 };
    const u = new URL(buildGithubUrl(p));
    expect(u.searchParams.get("q")).toBe(buildGithubQuery(p));
    expect(u.searchParams.get("q")).toContain("language:C++ foo & bar");
    expect(u.searchParams.get("per_page")).toBe("7");
    expect(perPageFor({ limit: 10, min_amount_usd: -5 })).toBe(10);
    expect(perPageFor({ limit: 0.4, min_amount_usd: 10 })).toBe(2);
  });

  it("falls back to an empty repo when neither URL is a GitHub repository URL", () => {
    const m = mapGithubItem({
      title: "Fix thing",
      html_url: "https://gitlab.com/o/r/-/issues/3",
      repository_url: 42,
      body: "Reward: $125",
      created_at: null,
    });
    expect(m).toEqual({
      title: "Fix thing",
      repo: "",
      url: "https://gitlab.com/o/r/-/issues/3",
      labels: [],
      created_at: "",
      amount_usd: 125,
      source: "github",
    });
    expect(mapGithubItem({ title: "t", html_url: "not a url", repository_url: "also not a url" })?.repo).toBe("");
  });

  it("filters by min_amount_usd and slices by limit while keeping API order", async () => {
    const item = (n: number, title: string) => ({
      title,
      html_url: `https://github.com/o/r/issues/${n}`,
      labels: ["bounty"],
      created_at: "2026-03-01T00:00:00Z",
    });
    const m = mockFetch(() =>
      jsonResponse({ items: [item(1, "$60"), item(2, "$400"), item(3, "$10"), item(4, "$200")] }),
    );
    const results = await new GithubClient({ fetch: m.fetch }).search({ limit: 2, min_amount_usd: 50 });
    expect(results.map((r) => r.title)).toEqual(["$60", "$400"]);
    expect(results.map((r) => r.amount_usd)).toEqual([60, 400]);
    expect(new URL(m.calls[0]!.url).searchParams.get("per_page")).toBe("4");
  });

  it("skips items with wrong-typed title or html_url fields", async () => {
    const m = mockFetch(() =>
      jsonResponse({
        items: [
          { title: "no url" },
          { title: 7, html_url: "https://github.com/o/r/issues/2" },
          { title: "ok", html_url: "https://github.com/o/r/issues/3", labels: [null, { name: "bug" }] },
        ],
      }),
    );
    const results = await new GithubClient({ fetch: m.fetch }).search({});
    expect(results).toHaveLength(1);
    expect(results[0]?.title).toBe("ok");
    expect(results[0]?.labels).toEqual(["bug"]);
  });

  it("formats error details from non-object JSON, error arrays and long non-JSON bodies", () => {
    expect(githubErrorMessage(500, h(), "[]", false, NOW)).toBe("GitHub API error 500");
    expect(githubErrorMessage(500, h(), '"plain"', false, NOW)).toBe("GitHub API error 500");
    expect(githubErrorMessage(500, h(), "42", false, NOW)).toBe("GitHub API error 500");
    expect(githubErrorMessage(502, h(), "  Bad Gateway \n", false, NOW)).toBe("GitHub API error 502: Bad Gateway");
    expect(githubErrorMessage(503, h(), "x".repeat(250), false, NOW)).toBe(
      `GitHub API error 503: ${"x".repeat(200)}`,
    );
    expect(
      githubErrorMessage(
        422,
        h(),
        JSON.stringify({
          message: "Validation Failed",
          errors: [{ message: "first" }, null, { message: 42 }, "raw", { message: "second" }],
        }),
        false,
        NOW,
      ),
    ).toBe("GitHub rejected the search query (422): Validation Failed: first: second; check the language and keywords");
    expect(githubErrorMessage(422, h(), '{"message":"Validation Failed","errors":"oops"}', false, NOW)).toBe(
      "GitHub rejected the search query (422): Validation Failed; check the language and keywords",
    );
    expect(githubErrorMessage(500, h(), '{"message":null,"errors":[{"message":"only error"}]}', false, NOW)).toBe(
      "GitHub API error 500: only error",
    );
  });

  it("parses fractional Retry-After seconds and whitespace-padded reset headers", () => {
    expect(rateLimitResetAt(h({ "retry-after": "0.5" }), NOW)).toBe(NOW + 500);
    expect(rateLimitResetAt(h({ "retry-after": "2.25" }), NOW)).toBe(NOW + 2250);
    expect(rateLimitResetAt(h({ "retry-after": "   ", "x-ratelimit-reset": "1800000000" }), NOW)).toBe(
      1_800_000_000_000,
    );
    expect(rateLimitResetAt(h({ "x-ratelimit-reset": "  1800000000  " }), NOW)).toBe(1_800_000_000_000);
  });

  it("formats secondary rate limits and exact rate-limit hints with token or reset header", () => {
    expect(isRateLimitResponse(403, h({ "x-ratelimit-remaining": "0" }), "{}")).toBe(true);
    expect(isRateLimitResponse(403, h(), '{"message":"Secondary Rate Limit Exceeded"}')).toBe(true);
    expect(githubErrorMessage(403, h(), '{"message":"Secondary Rate Limit Exceeded"}', false, NOW)).toBe(
      "GitHub rate limit hit; resets at an unknown time; set GITHUB_TOKEN to raise the limit",
    );
    const resetSec = Math.floor(NOW / 1000) + 60;
    expect(githubErrorMessage(429, h({ "x-ratelimit-reset": String(resetSec) }), "{}", true, NOW)).toBe(
      `GitHub rate limit hit; resets at ${new Date(resetSec * 1000).toISOString()}; authenticated limit reached, wait before retrying`,
    );
  });
});
