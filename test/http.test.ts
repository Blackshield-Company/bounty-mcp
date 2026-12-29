import { afterEach, describe, expect, it, vi } from "vitest";
import { getText, parseJson, repoFromGithubUrl } from "../src/http.js";
import { SourceError, type FetchLike } from "../src/types.js";
import { headerOf } from "./helpers.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("repoFromGithubUrl", () => {
  it("extracts owner/repo from github.com issue, pull and repo URLs", () => {
    expect(repoFromGithubUrl("https://github.com/owner/repo/issues/123")).toBe("owner/repo");
    expect(repoFromGithubUrl("https://www.github.com/Owner/Repo/pull/4?x=1#y")).toBe("Owner/Repo");
    expect(repoFromGithubUrl("https://github.com/owner/repo/")).toBe("owner/repo");
    expect(repoFromGithubUrl("https://github.com/owner/repo")).toBe("owner/repo");
  });

  it("extracts owner/repo from api.github.com repository URLs", () => {
    expect(repoFromGithubUrl("https://api.github.com/repos/owner/repo")).toBe("owner/repo");
    expect(repoFromGithubUrl("https://api.github.com/repos/owner/repo/issues/1")).toBe("owner/repo");
  });

  it("returns null for non-GitHub hosts, incomplete paths and invalid input", () => {
    expect(repoFromGithubUrl("https://github.com/owner")).toBeNull();
    expect(repoFromGithubUrl("https://api.github.com/repos/owner")).toBeNull();
    expect(repoFromGithubUrl("https://api.github.com/user/repos")).toBeNull();
    expect(repoFromGithubUrl("https://gitlab.com/owner/repo")).toBeNull();
    expect(repoFromGithubUrl("https://github.com.evil.example/owner/repo")).toBeNull();
    expect(repoFromGithubUrl("https://notgithub.com/owner/repo")).toBeNull();
    expect(repoFromGithubUrl("github.com/owner/repo")).toBeNull();
    expect(repoFromGithubUrl("not a url")).toBeNull();
    expect(repoFromGithubUrl("")).toBeNull();
    expect(repoFromGithubUrl(null)).toBeNull();
    expect(repoFromGithubUrl(undefined)).toBeNull();
  });
});

describe("parseJson", () => {
  it("parses any valid JSON value", () => {
    expect(parseJson('{"a":1}', "X")).toEqual({ a: 1 });
    expect(parseJson("[1,2]", "X")).toEqual([1, 2]);
    expect(parseJson("null", "X")).toBeNull();
    expect(parseJson("0", "X")).toBe(0);
  });

  it("throws a SourceError with the label on invalid JSON", () => {
    for (const body of ["", "{bad", "[1,]", "undefined"]) {
      expect(() => parseJson(body, "Opire")).toThrow(SourceError);
      expect(() => parseJson(body, "Opire")).toThrow("Opire returned invalid JSON");
    }
  });
});

describe("getText", () => {
  it("performs a GET with headers and signal and reads body text even on non-2xx", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      seen = init;
      return new Response("not found body", { status: 404, headers: { "x-trace": "abc" } });
    };
    const res = await getText(fetchImpl, "https://example.com/api", { "X-Test": "yes" }, 5_000, "GitHub");
    expect(res.status).toBe(404);
    expect(res.ok).toBe(false);
    expect(res.body).toBe("not found body");
    expect(res.headers.get("x-trace")).toBe("abc");
    expect(seen?.method).toBe("GET");
    expect(headerOf(seen, "x-test")).toBe("yes");
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it("wraps network failures with cause details and non-Error throws", async () => {
    const withCause: FetchLike = async () => {
      throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    };
    await expect(getText(withCause, "https://example.com", {}, 5_000, "GitHub")).rejects.toThrow(
      "GitHub request failed: fetch failed (connect ECONNREFUSED)",
    );

    const plain: FetchLike = async () => {
      throw new Error("socket hang up");
    };
    await expect(getText(plain, "https://example.com", {}, 5_000, "GitHub")).rejects.toThrow(
      "GitHub request failed: socket hang up",
    );

    const nonError: FetchLike = async () => {
      throw "offline";
    };
    await expect(getText(nonError, "https://example.com", {}, 5_000, "GitHub")).rejects.toThrow(
      "GitHub request failed: offline",
    );
  });

  it("wraps body read failures as SourceError", async () => {
    const brokenBody: FetchLike = async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error("stream broke"));
          },
        }),
        { status: 200 },
      );
    await expect(getText(brokenBody, "https://example.com", {}, 5_000, "Opire")).rejects.toThrow(
      "Opire request failed: stream broke",
    );
  });

  it("aborts after timeoutMs and reports a SourceError with rounded seconds", async () => {
    vi.useFakeTimers();
    const hang: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const pending = getText(hang, "https://example.com", {}, 5_000, "GitHub").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4_999);
    await vi.advanceTimersByTimeAsync(1);
    const err = await pending;
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toBe("GitHub request timed out after 5s");
  });

  it("rejects at timeout even when fetch or body read ignores the abort signal", async () => {
    vi.useFakeTimers();
    const hangingFetch: FetchLike = () => new Promise<Response>(() => {});
    const hangingBody: FetchLike = async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });

    for (const fetchImpl of [hangingFetch, hangingBody]) {
      let outcome: unknown = "pending";
      void getText(fetchImpl, "https://example.com", {}, 5_000, "Opire").then(
        (value) => {
          outcome = value;
        },
        (err: unknown) => {
          outcome = err;
        },
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(outcome).toBeInstanceOf(SourceError);
      expect((outcome as Error).message).toBe("Opire request timed out after 5s");
    }
  });

  it("clears the timer once the body has been read", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fast: FetchLike = async (_url, init) => {
      signal = init?.signal;
      return new Response("done", { status: 200 });
    };
    const res = await getText(fast, "https://example.com", {}, 5_000, "GitHub");
    expect(res.body).toBe("done");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signal?.aborted).toBe(false);
  });
});
