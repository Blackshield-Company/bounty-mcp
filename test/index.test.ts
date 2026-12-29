import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/version.js";
import { main } from "../src/index.js";

const mocks = vi.hoisted(() => ({
  runSelftest: vi.fn(async () => 0),
  connect: vi.fn(async (_transport: unknown) => {}),
}));

vi.mock("../src/selftest.js", () => ({ runSelftest: mocks.runSelftest }));
vi.mock("../src/server.js", () => ({
  createServer: () => ({ connect: mocks.connect }),
}));

let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mocks.runSelftest.mockClear();
  mocks.connect.mockClear();
  outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  outSpy.mockRestore();
  errSpy.mockRestore();
});

describe("main CLI argument handling", () => {
  it("prints help and version for valid flags", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(String(outSpy.mock.calls[0]?.[0])).toContain("Usage:");
    expect(await main(["-v"])).toBe(0);
    expect(outSpy.mock.calls.at(-1)?.[0]).toBe(`${VERSION}\n`);
    expect(mocks.runSelftest).not.toHaveBeenCalled();
  });

  it("runs selftest without extra arguments", async () => {
    mocks.runSelftest.mockResolvedValueOnce(1);
    expect(await main(["--selftest"])).toBe(1);
    expect(mocks.runSelftest).toHaveBeenCalledTimes(1);
  });

  it("rejects trailing arguments after known flags without running them", async () => {
    for (const args of [
      ["--help", "extra"],
      ["-h", "extra"],
      ["--version", "extra"],
      ["-v", "extra"],
      ["--selftest", "extra"],
    ]) {
      outSpy.mockClear();
      errSpy.mockClear();
      expect(await main(args)).toBe(2);
      expect(outSpy).not.toHaveBeenCalled();
      expect(String(errSpy.mock.calls[0]?.[0])).toContain("Unknown argument: extra");
    }
    expect(mocks.runSelftest).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("rejects unknown arguments with exit code 2", async () => {
    expect(await main(["bogus", "--help"])).toBe(2);
    expect(String(errSpy.mock.calls[0]?.[0])).toContain("Unknown argument: bogus");
    expect(mocks.runSelftest).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("connects the stdio server when invoked with no arguments", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await main([])).toBeNull();
      expect(mocks.connect).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(`bounty-mcp ${VERSION} running on stdio`);
    } finally {
      log.mockRestore();
    }
  });

  it("does not run main or write output when imported as a module", async () => {
    const prevArgv = process.argv;
    const prevExitCode = process.exitCode;
    process.argv = ["node", "host-script.js"];
    mocks.connect.mockClear();
    mocks.runSelftest.mockClear();
    try {
      vi.resetModules();
      await import("../src/index.js");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.runSelftest).not.toHaveBeenCalled();
      expect(outSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      process.argv = prevArgv;
      process.exitCode = prevExitCode;
    }
  });
});
