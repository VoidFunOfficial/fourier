import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";

const CGROUP_V2_MAX_PATH = "/sys/fs/cgroup/memory.max";
const CGROUP_V2_CURRENT_PATH = "/sys/fs/cgroup/memory.current";
const CGROUP_V2_STAT_PATH = "/sys/fs/cgroup/memory.stat";
const CGROUP_V1_LIMIT_PATH = "/sys/fs/cgroup/memory/memory.limit_in_bytes";
const CGROUP_V1_USAGE_PATH = "/sys/fs/cgroup/memory/memory.usage_in_bytes";
const PROC_MEMINFO_PATH = "/proc/meminfo";

function readTextSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function parseCgroupMemoryLimit(
  raw: string | undefined,
  hostTotalBytes: number,
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "max") return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  // cgroup v1 reports a near-2^63 sentinel when unlimited.
  if (value >= hostTotalBytes) return undefined;
  return value;
}

export function parseCgroupMemoryValue(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

export function parseCgroupInactiveFile(statText: string | undefined): number {
  if (statText === undefined) return 0;
  const match = /^inactive_file\s+(\d+)$/m.exec(statText);
  if (!match?.[1]) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function parseLinuxMemAvailable(
  meminfo: string | undefined,
): number | undefined {
  if (meminfo === undefined) return undefined;
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  if (!match?.[1]) return undefined;
  const kib = Number(match[1]);
  if (!Number.isFinite(kib) || kib < 0) return undefined;
  return kib * 1024;
}

export function resolveCgroupMemorySnapshot(
  hostTotalBytes: number,
  files: {
    v2Max?: string | undefined;
    v2Current?: string | undefined;
    v2Stat?: string | undefined;
    v1Limit?: string | undefined;
    v1Usage?: string | undefined;
  },
): { limitBytes: number; availableBytes: number } | undefined {
  const v2Limit = parseCgroupMemoryLimit(files.v2Max, hostTotalBytes);
  if (v2Limit !== undefined) {
    const current = parseCgroupMemoryValue(files.v2Current) ?? 0;
    const reclaimable = parseCgroupInactiveFile(files.v2Stat);
    const used = Math.max(0, current - reclaimable);
    return {
      limitBytes: v2Limit,
      availableBytes: Math.max(0, v2Limit - used),
    };
  }
  const v1Limit = parseCgroupMemoryLimit(files.v1Limit, hostTotalBytes);
  if (v1Limit !== undefined) {
    const usage = parseCgroupMemoryValue(files.v1Usage) ?? 0;
    return {
      limitBytes: v1Limit,
      availableBytes: Math.max(0, v1Limit - usage),
    };
  }
  return undefined;
}

function linuxCgroupSnapshot(hostTotalBytes: number) {
  return resolveCgroupMemorySnapshot(hostTotalBytes, {
    v2Max: readTextSafe(CGROUP_V2_MAX_PATH),
    v2Current: readTextSafe(CGROUP_V2_CURRENT_PATH),
    v2Stat: readTextSafe(CGROUP_V2_STAT_PATH),
    v1Limit: readTextSafe(CGROUP_V1_LIMIT_PATH),
    v1Usage: readTextSafe(CGROUP_V1_USAGE_PATH),
  });
}

/** Total memory visible to this process, respecting Linux container cgroup limits. */
export function effectiveTotalMemoryBytes(): number {
  const hostTotal = totalmem();
  if (process.platform !== "linux") return hostTotal;
  const cgroup = linuxCgroupSnapshot(hostTotal);
  return cgroup ? Math.min(hostTotal, cgroup.limitBytes) : hostTotal;
}

/** Available memory visible to this process, respecting MemAvailable and cgroup limits. */
export function effectiveFreeMemoryBytes(): number {
  const hostTotal = totalmem();
  const hostFree = freemem();
  if (process.platform !== "linux") return hostFree;
  const memAvailable =
    parseLinuxMemAvailable(readTextSafe(PROC_MEMINFO_PATH)) ?? hostFree;
  const cgroup = linuxCgroupSnapshot(hostTotal);
  return cgroup ? Math.min(memAvailable, cgroup.availableBytes) : memAvailable;
}
