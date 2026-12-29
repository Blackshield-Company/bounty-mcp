import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GithubClient } from "../src/github.js";
import { mergeBounties } from "../src/merge.js";
import { OpireClient } from "../src/opire.js";
import { RateLimiter } from "../src/ratelimit.js";
import { runSelftest } from "../src/selftest.js";
import { createClients, createServer, searchAllSources, type ServerDeps } from "../src/server.js";
import type { Bounty } from "../src/types.js";
import { fixtureFetch, headerOf, jsonResponse, mockFetch } from "./helpers.js";

vi.mock("../src/merge.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/merge.js")>();
  return { ...orig, mergeBounties: vi.fn(orig.mergeBounties) };
});

let client: Client | undefined;

async function connect(deps: ServerDeps): Promise<Client> {
  const server = createServer({ githubToken: "", ...deps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-extra", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close().catch(() => {});
  client = undefined;
});

function text(res: Awaited<ReturnType<Client["callTool"]>>): string {
  return (res.content as { text: string }[])[0]!.text;
}

interface Payload {
  count: number;
  results: Bounty[];
  warnings?: string[];
}

function payload(res: Awaited<ReturnType<Client["callTool"]>>): Payload {
  return JSON.parse(text(res)) as Payload;
}

describe("runSelftest non-Error failures and query contract", () => {
  it("formats non-Error rejection reasons via String and exits 1 when all sources fail", async () => {
    const ghSpy = vi.spyOn(GithubClient.prototype, "search").mockRejectedValueOnce("raw string error");
    const opSpy = vi.spyOn(OpireClient.prototype, "search").mockRejectedValueOnce(42);
    const lines: string[] = [];
    const code = await runSelftest({ githubToken: "", write: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines).toEqual([
      "github: FAILED: raw string error",
      "opire: FAILED: 42",
      "selftest: 0/2 sources OK",
    ]);
    expect(ghSpy).toHaveBeenCalledWith({ limit: 5 });
    expect(opSpy).toHaveBeenCalledWith({ limit: 5 });
  });

  it("stringifies non-Error objects with custom toString and still exits 0 when one source succeeds", async () => {
    vi.spyOn(GithubClient.prototype, "search").mockRejectedValueOnce({
      toString: () => "custom failure",
    });
    const sample: Bounty = {
      title: "One",
      repo: "o/r",
      url: "https://github.com/o/r/issues/1",
      labels: [],
      created_at: "2026-01-01T00:00:00Z",
      amount_usd: 10,
      source: "opire",
    };
    vi.spyOn(OpireClient.prototype, "search").mockResolvedValueOnce([sample]);
    const lines: string[] = [];
    const code = await runSelftest({ githubToken: "", write: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(lines).toEqual([
      "github: FAILED: custom failure",
      "opire: OK 1 result (first: One https://github.com/o/r/issues/1)",
      "selftest: 1/2 sources OK",
    ]);
  });
});

describe("createClients and searchAllSources options", () => {
  it("falls back to GITHUB_TOKEN only when githubToken is undefined and adjusts limiter", async () => {
    const prev = process.env.GITHUB_TOKEN;
    try {
      delete process.env.GITHUB_TOKEN;
      const m1 = fixtureFetch();
      const c1 = createClients({ fetch: m1.fetch });
      await c1.github.search({});
      expect(headerOf(m1.calls[0]?.init, "authorization")).toBeNull();
      expect(c1.github.limiter.limit).toBe(10);

      process.env.GITHUB_TOKEN = "env-tok";
      const m2 = fixtureFetch();
      const c2 = createClients({ fetch: m2.fetch, githubToken: "explicit-tok" });
      await c2.github.search({});
      expect(headerOf(m2.calls[0]?.init, "authorization")).toBe("Bearer explicit-tok");
      expect(c2.github.limiter.limit).toBe(25);

      const m3 = fixtureFetch();
      const c3 = createClients({ fetch: m3.fetch });
      await c3.github.search({});
      expect(headerOf(m3.calls[0]?.init, "authorization")).toBe("Bearer env-tok");
      expect(c3.github.limiter.limit).toBe(25);
    } finally {
      if (prev === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prev;
    }
  });

  it("uses an injected githubLimiter and now clock", async () => {
    const now = () => 1_000_000;
    const limiter = new RateLimiter({ limit: 1, windowMs: 60_000, now });
    const m = fixtureFetch();
    const clients = createClients({ fetch: m.fetch, githubToken: "", githubLimiter: limiter, now });
    expect(clients.github.limiter).toBe(limiter);
    await clients.github.search({});
    await expect(clients.github.search({})).rejects.toThrow("rate limit: retry in 60s");
    expect(m.calls).toHaveLength(1);
  });

  it("preserves requested source order in warnings and passes candidates option to clients", async () => {
    const clients = createClients({ fetch: fixtureFetch().fetch, githubToken: "" });
    const ghSpy = vi.spyOn(clients.github, "search").mockRejectedValue("gh down");
    const opSpy = vi.spyOn(clients.opire, "search").mockRejectedValue(new Error("op down"));
    const params = { sources: ["opire", "github"] as const, limit: 7, min_amount_usd: 20 };
    const r = await searchAllSources(clients, { ...params, sources: [...params.sources] });
    expect(r).toEqual({
      results: [],
      warnings: ["opire: op down", "github: gh down"],
      allFailed: true,
    });
    expect(ghSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 7, min_amount_usd: 20 }), { candidates: true });
    expect(opSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 7, min_amount_usd: 20 }), { candidates: true });
  });
});

describe("MCP search_bounties additional error and boundary paths", () => {
  it("returns isError from the outer catch when merging throws an Error or non-Error", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    vi.mocked(mergeBounties).mockImplementationOnce(() => {
      throw new Error("merge exploded");
    });
    const res1 = await c.callTool({ name: "search_bounties", arguments: {} });
    expect(res1.isError).toBe(true);
    expect(text(res1)).toBe("search_bounties failed: merge exploded");
    expect(res1.structuredContent).toBeUndefined();

    vi.mocked(mergeBounties).mockImplementationOnce(() => {
      throw "string merge failure";
    });
    const res2 = await c.callTool({ name: "search_bounties", arguments: {} });
    expect(res2.isError).toBe(true);
    expect(text(res2)).toBe("search_bounties failed: string merge failure");
  });

  it("joins all-source failure warnings with semicolons in selected source order", async () => {
    const m = mockFetch(() => jsonResponse({ message: "nope" }, 503));
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({
      name: "search_bounties",
      arguments: { sources: ["opire", "github"] },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(
      'search_bounties failed: all sources failed: opire: Opire API error 503: {"message":"nope"}; github: GitHub API error 503: nope',
    );
  });

  it("accepts limit 50 and min_amount_usd 0 boundaries and rejects limit 51 without fetching", async () => {
    const m = fixtureFetch();
    const c = await connect({ fetch: m.fetch });
    const okRes = await c.callTool({
      name: "search_bounties",
      arguments: { limit: 50, min_amount_usd: 0 },
    });
    expect(okRes.isError).toBeFalsy();
    expect(payload(okRes).results.map((r) => r.amount_usd)).toEqual([100, 100, 100, 42, 20, null]);
    const callsAfterOk = m.calls.length;
    expect(callsAfterOk).toBe(2);

    const badRes = await c.callTool({ name: "search_bounties", arguments: { limit: 51 } });
    expect(badRes.isError).toBe(true);
    expect(m.calls).toHaveLength(callsAfterOk);
  });
});
