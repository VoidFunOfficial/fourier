import { describe, expect, test } from "bun:test";
import {
  parseCgroupMemoryLimit,
  parseLinuxMemAvailable,
  resolveCgroupMemorySnapshot,
} from "../src/system-memory.ts";

describe("system-memory cgroup and procfs parsing", () => {
  const gib = 1024 * 1024 * 1024;

  test("parseCgroupMemoryLimit parses finite limits and ignores unlimited sentinels", () => {
    expect(parseCgroupMemoryLimit("max\n", 64 * gib)).toBeUndefined();
    expect(parseCgroupMemoryLimit("", 64 * gib)).toBeUndefined();
    expect(
      parseCgroupMemoryLimit("9223372036854771712\n", 64 * gib),
    ).toBeUndefined();
    expect(parseCgroupMemoryLimit(String(4 * gib), 64 * gib)).toBe(4 * gib);
  });

  test("parseLinuxMemAvailable parses MemAvailable in KiB", () => {
    const sample = [
      "MemTotal:       16384000 kB",
      "MemFree:         1024000 kB",
      "MemAvailable:    8192000 kB",
    ].join("\n");
    expect(parseLinuxMemAvailable(sample)).toBe(8192000 * 1024);
    expect(parseLinuxMemAvailable("MemTotal: 1000 kB")).toBeUndefined();
  });

  test("resolveCgroupMemorySnapshot computes available headroom for cgroup v2 and v1", () => {
    const v2 = resolveCgroupMemorySnapshot(64 * gib, {
      v2Max: `${4 * gib}\n`,
      v2Current: `${2 * gib}\n`,
      v2Stat: `anon ${gib}\ninactive_file ${512 * 1024 * 1024}\n`,
    });
    expect(v2).toEqual({
      limitBytes: 4 * gib,
      availableBytes: 2.5 * gib,
    });

    const v1 = resolveCgroupMemorySnapshot(64 * gib, {
      v2Max: "max\n",
      v1Limit: `${2 * gib}\n`,
      v1Usage: `${512 * 1024 * 1024}\n`,
    });
    expect(v1).toEqual({
      limitBytes: 2 * gib,
      availableBytes: 1.5 * gib,
    });

    expect(
      resolveCgroupMemorySnapshot(64 * gib, { v2Max: "max\n" }),
    ).toBeUndefined();
  });
});
