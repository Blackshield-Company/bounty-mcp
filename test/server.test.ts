import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClients, createServer, searchAllSources, type ServerDeps } from "../src/server.js";
import { runSelftest } from "../src/selftest.js";
import type { Bounty } from "../src/types.js";
import { VERSION } from "../src/version.js";
import { fixtureFetch, headerOf, jsonResponse, mockFetch } from "./helpers.js";

let client: Client | undefined;

async function connect(deps: ServerDeps): Promise<Client> {
  const server = createServer({ githubToken: "", ...deps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

afterEach(async () => {
  await client?.close();
  client = undefined;
});

interface Payload {
  count: number;
  results: Bounty[];
  warnings?: string[];
}

function payload(res: Awaited<ReturnType<Client["callTool"]>>): Payload {
  const content = res.content as { type: string; text: string }[];
  return JSON.parse(content[0]!.text) as Payload;
}

function text(res: Awaited<ReturnType<Client["callTool"]>>): string {
  return (res.content as { text: string }[])[0]!.text;
}

const githubDown = () =>
  mockFetch((url) =>
    url.startsWith("https://api.opire.dev/")
      ? fixtureFetch().fetch(url)
      : jsonResponse({ message: "Bad credentials" }, 401),
  );

describe("MCP server", () => {
  it("version matches package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });

  it("lists the three tools", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "search_bounties",
      "search_github_bounties",
      "search_opire_rewards",
    ]);
    const gh = tools.find((t) => t.name === "search_github_bounties");
    expect(Object.keys(gh?.inputSchema.properties ?? {}).sort()).toEqual([
      "keywords",
      "language",
      "limit",
      "min_amount_usd",
    ]);
  });

  it("search_github_bounties returns JSON text and structuredContent", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const res = await c.callTool({ name: "search_github_bounties", arguments: { limit: 2 } });
    expect(res.isError).toBeFalsy();
    const p = payload(res);
    expect(p.count).toBe(2);
    expect(p.results[0]?.source).toBe("github");
    expect(res.structuredContent).toEqual(p);
  });

  it("search_opire_rewards filters by keywords", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const res = await c.callTool({ name: "search_opire_rewards", arguments: { keywords: "rencfs" } });
    expect(payload(res).results.map((r) => r.repo)).toEqual(["radumarias/rencfs"]);
  });

  it("search_bounties merges both sources sorted by amount", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: {} });
    const p = payload(res);
    expect(p.warnings).toBeUndefined();
    expect(p.count).toBe(6);
    expect(p.results.map((r) => r.amount_usd)).toEqual([100, 100, 100, 42, 20, null]);
    expect(new Set(p.results.map((r) => r.source))).toEqual(new Set(["github", "opire"]));
  });

  it("search_bounties respects sources and min_amount_usd", async () => {
    const m = fixtureFetch();
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({
      name: "search_bounties",
      arguments: { sources: ["opire"], min_amount_usd: 30 },
    });
    expect(payload(res).results.map((r) => r.amount_usd)).toEqual([100, 42]);
    expect(m.calls.every((call) => call.url.startsWith("https://api.opire.dev/"))).toBe(true);
  });

  it("search_bounties fetches full candidate sets so the limit applies after sorting", async () => {
    const issue = (n: number, title: string, created_at: string) => ({
      title,
      html_url: `https://github.com/o/r/issues/${n}`,
      labels: ["bounty"],
      created_at,
    });
    // Newest first, as GitHub returns them; the biggest bounty is the oldest.
    const ghItems = [
      issue(1, "small $10", "2026-10-03T00:00:00Z"),
      issue(2, "no amount", "2026-10-02T00:00:00Z"),
      issue(3, "big $900", "2026-10-01T00:00:00Z"),
    ];
    const reward = (n: number, cents: number, createdAt: number) => ({
      title: `reward ${n}`,
      url: `https://github.com/p/q/issues/${n}`,
      createdAt,
      pendingPrice: { value: cents, unit: "USD_CENT" },
    });
    const m = mockFetch((url) => {
      if (url.startsWith("https://api.opire.dev/")) {
        return jsonResponse([reward(1, 500, 3_000), reward(2, 50_000, 1_000)]);
      }
      const perPage = Number(new URL(url).searchParams.get("per_page"));
      return jsonResponse({ items: ghItems.slice(0, perPage) });
    });
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: { limit: 2 } });
    expect(payload(res).results.map((r) => r.title)).toEqual(["big $900", "reward 2"]);
    const gh = m.calls.find((call) => call.url.startsWith("https://api.github.com/"));
    expect(new URL(gh!.url).searchParams.get("per_page")).toBe("100");
  });

  it("search_bounties applies min_amount_usd after dedupe, keeping provenance", async () => {
    const url = "https://github.com/o/r/issues/7";
    const m = mockFetch((u) =>
      u.startsWith("https://api.opire.dev/")
        ? jsonResponse([
            { title: "Port it", url, createdAt: 1_000, pendingPrice: { value: 20_000, unit: "USD_CENT" } },
          ])
        : jsonResponse({
            items: [{ title: "Port it", html_url: url, labels: ["bounty", "help wanted"], created_at: "2026-01-01T00:00:00Z" }],
          }),
    );
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: { min_amount_usd: 50 } });
    const [item, ...rest] = payload(res).results;
    expect(rest).toHaveLength(0);
    expect(item?.amount_usd).toBe(200);
    expect(item?.sources?.sort()).toEqual(["github", "opire"]);
    expect(item?.labels).toEqual(expect.arrayContaining(["bounty", "help wanted", "opire"]));
  });

  it("search_opire_rewards sorts by amount before the limit", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const res = await c.callTool({ name: "search_opire_rewards", arguments: { limit: 2 } });
    expect(payload(res).results.map((r) => r.amount_usd)).toEqual([100, 42]);
  });

  it("search_bounties returns partial results with a warning when one source fails", async () => {
    const c = await connect({ fetch: githubDown().fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: {} });
    expect(res.isError).toBeFalsy();
    const p = payload(res);
    expect(p.results.every((r) => r.source === "opire")).toBe(true);
    expect(p.warnings).toEqual([expect.stringContaining("github: GitHub rejected the credentials (401)")]);
  });

  it("search_bounties is an error only when all sources fail", async () => {
    const c = await connect({ fetch: mockFetch(() => jsonResponse({}, 500)).fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("all sources failed");
    expect(text(res)).toContain("github: GitHub API error 500");
    expect(text(res)).toContain("opire: Opire API error 500");
  });

  it("tool errors come back as isError results", async () => {
    const c = await connect({ fetch: githubDown().fetch });
    const res = await c.callTool({ name: "search_github_bounties", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("search_github_bounties failed: GitHub rejected the credentials (401)");
  });

  it("rejects invalid arguments", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const res = await c.callTool({ name: "search_github_bounties", arguments: { limit: 500 } });
    expect(res.isError).toBe(true);
  });

  it("search_opire_rewards errors come back as isError results", async () => {
    const c = await connect({ fetch: mockFetch(() => jsonResponse({}, 503)).fetch });
    const res = await c.callTool({ name: "search_opire_rewards", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("search_opire_rewards failed: Opire API error 503");
  });

  it("search_bounties returns github results with a warning when opire fails", async () => {
    const upstream = fixtureFetch();
    const m = mockFetch((url) =>
      url.startsWith("https://api.opire.dev/") ? jsonResponse({}, 503) : upstream.fetch(url),
    );
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: {} });
    expect(res.isError).toBeFalsy();
    const p = payload(res);
    expect(p.results).toHaveLength(3);
    expect(p.results.every((r) => r.source === "github")).toBe(true);
    expect(p.warnings).toEqual([expect.stringContaining("opire: Opire API error 503")]);
  });

  it("search_bounties fails when every selected source fails, even if an unselected one is healthy", async () => {
    const c = await connect({ fetch: githubDown().fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: { sources: ["github"] } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("all sources failed");
    expect(text(res)).not.toContain("opire:");
  });

  it("search_bounties applies quoted language filters consistently across sources", async () => {
    const c = await connect({ fetch: fixtureFetch().fetch });
    const rust = await c.callTool({ name: "search_bounties", arguments: { language: '"Rust"' } });
    const rustResults = payload(rust).results;
    expect(rustResults.some((r) => r.source === "opire")).toBe(true);
    expect(rustResults.filter((r) => r.source === "github").every((r) => r.languages?.includes("Rust"))).toBe(true);

    const quoteOnly = await c.callTool({ name: "search_bounties", arguments: { language: '""' } });
    const allResults = payload(quoteOnly).results;
    expect(allResults).toHaveLength(6);
    expect(allResults.filter((r) => r.source === "github").every((r) => r.languages === undefined)).toBe(true);
  });

  it("search_bounties queries a duplicated selected source only once", async () => {
    const m = fixtureFetch();
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({
      name: "search_bounties",
      arguments: { sources: ["github", "github"] },
    });
    expect(res.isError).toBeFalsy();
    expect(m.calls.filter((call) => call.url.startsWith("https://api.github.com/"))).toHaveLength(1);
    expect(m.calls.filter((call) => call.url.startsWith("https://api.opire.dev/"))).toHaveLength(0);
    expect(payload(res).results).toHaveLength(3);
  });

  it("search_bounties is not an error when sources succeed with zero results", async () => {
    const m = mockFetch((url) =>
      url.startsWith("https://api.opire.dev/") ? jsonResponse([]) : jsonResponse({ items: [] }),
    );
    const c = await connect({ fetch: m.fetch });
    const res = await c.callTool({ name: "search_bounties", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(payload(res)).toEqual({ count: 0, results: [] });
  });

  it("rejects invalid search_bounties arguments without calling upstream", async () => {
    const m = fixtureFetch();
    const c = await connect({ fetch: m.fetch });
    for (const args of [
      { limit: 0 },
      { limit: 1.5 },
      { min_amount_usd: -1 },
      { sources: [] },
      { sources: ["gitlab"] },
    ]) {
      const res = await c.callTool({ name: "search_bounties", arguments: args });
      expect(res.isError).toBe(true);
    }
    expect(m.calls).toHaveLength(0);
  });
});

describe("createClients and searchAllSources", () => {
  it("uses GITHUB_TOKEN from the environment unless githubToken overrides it", async () => {
    const prev = process.env.GITHUB_TOKEN;
    try {
      process.env.GITHUB_TOKEN = "env-token";
      const m1 = fixtureFetch();
      await createClients({ fetch: m1.fetch }).github.search({});
      expect(headerOf(m1.calls[0]?.init, "authorization")).toBe("Bearer env-token");

      const m2 = fixtureFetch();
      await createClients({ fetch: m2.fetch, githubToken: "" }).github.search({});
      expect(headerOf(m2.calls[0]?.init, "authorization")).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prev;
    }
  });

  it("treats an empty sources array as all sources and dedupes repeated ones", async () => {
    const clients = createClients({ fetch: fixtureFetch().fetch, githubToken: "" });
    const ghSpy = vi.spyOn(clients.github, "search");
    const opSpy = vi.spyOn(clients.opire, "search");

    const all = await searchAllSources(clients, { sources: [] });
    expect(ghSpy).toHaveBeenCalledTimes(1);
    expect(opSpy).toHaveBeenCalledTimes(1);
    expect(all.results).toHaveLength(6);
    expect(all.warnings).toEqual([]);
    expect(all.allFailed).toBe(false);

    ghSpy.mockClear();
    opSpy.mockClear();
    const onlyOpire = await searchAllSources(clients, { sources: ["opire", "opire"] });
    expect(ghSpy).not.toHaveBeenCalled();
    expect(opSpy).toHaveBeenCalledTimes(1);
    expect(onlyOpire.results.length).toBeGreaterThan(0);
  });

  it("formats non-Error rejection reasons in warnings", async () => {
    const clients = createClients({ fetch: fixtureFetch().fetch, githubToken: "" });
    vi.spyOn(clients.github, "search").mockRejectedValue("string failure");
    const r = await searchAllSources(clients, {});
    expect(r.allFailed).toBe(false);
    expect(r.warnings).toEqual(["github: string failure"]);
    expect(r.results.length).toBeGreaterThan(0);
  });
});

describe("runSelftest", () => {
  it("reports each source and exits 0 when one succeeds", async () => {
    const lines: string[] = [];
    const code = await runSelftest({ fetch: githubDown().fetch, githubToken: "", write: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(lines[0]).toMatch(/^github: FAILED: GitHub rejected the credentials/);
    expect(lines[1]).toMatch(/^opire: OK 3 results \(first: c1work https:\/\/github\.com\/rodrigompy\/bugb\/issues\/1\)$/);
    expect(lines[2]).toBe("selftest: 1/2 sources OK");
  });

  it("exits 1 when every source fails", async () => {
    const lines: string[] = [];
    const code = await runSelftest({
      fetch: mockFetch(() => jsonResponse({}, 500)).fetch,
      githubToken: "",
      write: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(lines.at(-1)).toBe("selftest: 0/2 sources OK");
  });

  it("exits 0 when both sources succeed and formats singular and zero counts", async () => {
    const m = mockFetch((url) =>
      url.startsWith("https://api.opire.dev/")
        ? jsonResponse([])
        : jsonResponse({
            items: [{ title: "Only one", html_url: "https://github.com/o/r/issues/1", labels: [] }],
          }),
    );
    const lines: string[] = [];
    const code = await runSelftest({ fetch: m.fetch, githubToken: "", write: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(lines).toEqual([
      "github: OK 1 result (first: Only one https://github.com/o/r/issues/1)",
      "opire: OK 0 results",
      "selftest: 2/2 sources OK",
    ]);
  });

  it("propagates write failures without misreporting a passing source as failed", async () => {
    const lines: string[] = [];
    await expect(
      runSelftest({
        fetch: fixtureFetch().fetch,
        githubToken: "",
        write: (l) => {
          if (l.startsWith("github: OK")) throw new Error("sink broke");
          lines.push(l);
        },
      }),
    ).rejects.toThrow("sink broke");
    expect(lines).toEqual([]);
  });

  it("writes newline-terminated report lines to stdout by default", async () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const code = await runSelftest({ fetch: fixtureFetch().fetch, githubToken: "" });
      expect(code).toBe(0);
      const written = spy.mock.calls.map((c) => String(c[0]));
      expect(written).toHaveLength(3);
      expect(written.every((w) => w.endsWith("\n"))).toBe(true);
      expect(written[2]).toBe("selftest: 2/2 sources OK\n");
    } finally {
      spy.mockRestore();
    }
  });
});
