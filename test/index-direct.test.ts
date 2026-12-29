import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/version.js";

const mocks = vi.hoisted(() => ({
  runSelftest: vi.fn(),
  connect: vi.fn(),
  createServer: vi.fn(),
}));

vi.mock("../src/selftest.js", () => ({ runSelftest: mocks.runSelftest }));
vi.mock("../src/server.js", () => ({ createServer: mocks.createServer }));

const srcIndexPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));

let prevArgv: string[];
let prevExitCode: string | number | undefined;
let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.resetModules();
  mocks.runSelftest.mockReset();
  mocks.runSelftest.mockResolvedValue(0);
  mocks.connect.mockReset();
  mocks.connect.mockResolvedValue(undefined);
  mocks.createServer.mockReset();
  mocks.createServer.mockReturnValue({ connect: mocks.connect });

  prevArgv = process.argv;
  prevExitCode = process.exitCode;
  outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  outSpy.mockRestore();
  errSpy.mockRestore();
  logSpy.mockRestore();
  process.argv = prevArgv;
  process.exitCode = prevExitCode;
});

describe("index entrypoint direct-run guard and callbacks", () => {
  it("does not auto-run main when argv[1] is missing or empty even with flags present", async () => {
    for (const argv of [["node"], ["node", ""], ["node", "", "--version"]]) {
      process.argv = argv;
      process.exitCode = 23;
      vi.resetModules();
      await import("../src/index.js");
      await drainMicrotasks();
      expect(process.exitCode).toBe(23);
    }
    expect(mocks.createServer).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.runSelftest).not.toHaveBeenCalled();
    expect(outSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("does not auto-run main when argv[1] path cannot be resolved by realpathSync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bounty-mcp-index-"));
    try {
      process.argv = [process.execPath, join(dir, "nonexistent-entry.ts"), "--version"];
      process.exitCode = 17;
      vi.resetModules();
      await import("../src/index.js");
      await drainMicrotasks();
      expect(process.exitCode).toBe(17);
      expect(mocks.runSelftest).not.toHaveBeenCalled();
      expect(mocks.createServer).not.toHaveBeenCalled();
      expect(outSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs --version directly, writes only to stdout and sets exitCode from the resolved code", async () => {
    process.argv = [process.execPath, srcIndexPath, "--version"];
    process.exitCode = 55;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(outSpy).toHaveBeenCalledTimes(1);
    expect(outSpy).toHaveBeenCalledWith(`${VERSION}\n`);
    expect(process.exitCode).toBe(0);
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(mocks.runSelftest).not.toHaveBeenCalled();
    expect(mocks.createServer).not.toHaveBeenCalled();
  });

  it("runs -h directly and writes the usage text", async () => {
    process.argv = [process.execPath, srcIndexPath, "-h"];
    process.exitCode = 55;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(process.exitCode).toBe(0);
    const written = outSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(written).toContain(`bounty-mcp ${VERSION}`);
    expect(written).toContain("Usage:");
    expect(mocks.runSelftest).not.toHaveBeenCalled();
  });

  it("runs --selftest directly with no arguments and propagates a non-zero exit code", async () => {
    mocks.runSelftest.mockResolvedValueOnce(1);
    process.argv = [process.execPath, srcIndexPath, "--selftest"];
    process.exitCode = 0;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(mocks.runSelftest).toHaveBeenCalledTimes(1);
    expect(mocks.runSelftest).toHaveBeenCalledWith();
    expect(process.exitCode).toBe(1);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("starts the server when run directly with no flags and leaves exitCode unset for null", async () => {
    process.argv = [process.execPath, srcIndexPath];
    process.exitCode = 7;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(mocks.createServer).toHaveBeenCalledTimes(1);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(`bounty-mcp ${VERSION} running on stdio`);
    expect(outSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(7);
  });

  it("logs Error stack when stack is present and sets exitCode 1 on rejection", async () => {
    const err = new Error("direct boom");
    mocks.runSelftest.mockRejectedValueOnce(err);
    process.argv = [process.execPath, srcIndexPath, "--selftest"];
    process.exitCode = 0;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(err.stack).toBeTruthy();
    expect(logSpy).toHaveBeenCalledWith(err.stack);
    expect(logSpy).not.toHaveBeenCalledWith(err.message);
    expect(process.exitCode).toBe(1);
  });

  it("falls back to err.message when Error.stack is missing", async () => {
    const err = new Error("no stack msg");
    err.stack = undefined;
    mocks.runSelftest.mockRejectedValueOnce(err);
    process.argv = [process.execPath, srcIndexPath, "--selftest"];
    process.exitCode = 0;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith("no stack msg");
    expect(process.exitCode).toBe(1);
  });

  it("stringifies non-Error rejection reasons in the direct-run rejection handler", async () => {
    mocks.runSelftest.mockRejectedValueOnce(42);
    process.argv = [process.execPath, srcIndexPath, "--selftest"];
    process.exitCode = 0;
    vi.resetModules();
    await import("../src/index.js");
    await drainMicrotasks();

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith("42");
    expect(process.exitCode).toBe(1);
    expect(outSpy).not.toHaveBeenCalled();
  });
});
