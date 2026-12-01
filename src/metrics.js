import os from "node:os";
import fs from "node:fs/promises";
import fsSync from "node:fs";

async function readMetric(file) {
  try {
    return (await fs.readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

function isRunningInContainer() {
  return fsSync.existsSync("/.dockerenv") || fsSync.existsSync("/run/.containerenv");
}

function sampleHostCpu() {
  const cpus = os.cpus();
  if (!cpus?.length) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/**
 * Create a lightweight metrics collector supporting cgroup v2 containers,
 * cgroup v1 containers, and general Linux/macOS/VPS hosts.
 */
export function createMetricsCollector(homeDir) {
  let previousCgroupCpu = null;
  let previousHostCpu = null;

  async function readMemory() {
    // 1. cgroup v2
    const [v2Cur, v2Max] = await Promise.all([
      readMetric("/sys/fs/cgroup/memory.current"),
      readMetric("/sys/fs/cgroup/memory.max"),
    ]);
    if (v2Cur !== null && v2Max !== null && v2Max !== "max") {
      const used = Number(v2Cur);
      const total = Number(v2Max);
      if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
        return { used, total, source: "cgroup-v2" };
      }
    }

    // 2. cgroup v1
    const [v1Cur, v1Max] = await Promise.all([
      readMetric("/sys/fs/cgroup/memory/memory.usage_in_bytes"),
      readMetric("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
    ]);
    if (v1Cur !== null && v1Max !== null) {
      const used = Number(v1Cur);
      const total = Number(v1Max);
      // Very large sentinel (~2^63) indicates unlimited in cgroup v1.
      if (Number.isFinite(used) && Number.isFinite(total) && total > 0 && total < 1e15) {
        return { used, total, source: "cgroup-v1" };
      }
    }

    // 3. Avoid showing misleading host RAM in uncapped containers where host memory isn't the limit.
    if (v2Cur !== null && v2Max === "max" && isRunningInContainer()) {
      return null;
    }

    // 4. General host (VPS, dedicated server, local machine)
    const total = os.totalmem();
    const free = os.freemem();
    if (Number.isFinite(total) && total > 0) {
      return { used: Math.max(0, total - free), total, source: "host" };
    }
    return null;
  }

  async function readCpuPercent() {
    const [cpuStat, cpuMax] = await Promise.all([
      readMetric("/sys/fs/cgroup/cpu.stat"),
      readMetric("/sys/fs/cgroup/cpu.max"),
    ]);

    const usageLine = cpuStat?.split("\n").find((line) => line.startsWith("usage_usec "));
    const usage = usageLine ? Number(usageLine.split(/\s+/)[1]) : null;
    const now = performance.now();

    if (usage !== null && Number.isFinite(usage) && cpuMax !== null) {
      let cpuPercent = 0;
      if (previousCgroupCpu && usage >= previousCgroupCpu.usage) {
        const elapsedUsec = (now - previousCgroupCpu.time) * 1000;
        if (elapsedUsec > 0) {
          let cores = os.cpus()?.length || 1;
          const [quota, period] = cpuMax.split(/\s+/).map(Number);
          if (quota > 0 && period > 0) cores = quota / period;
          cpuPercent = Math.min(100, ((usage - previousCgroupCpu.usage) / elapsedUsec / cores) * 100);
        }
      }
      previousCgroupCpu = { usage, time: now };
      return cpuPercent;
    }

    // Fallback to host CPU sampling for non-cgroup hosts (macOS, regular VPS)
    const sample = sampleHostCpu();
    if (!sample) return null;
    let cpuPercent = 0;
    if (previousHostCpu) {
      const totalDelta = sample.total - previousHostCpu.total;
      const idleDelta = sample.idle - previousHostCpu.idle;
      if (totalDelta > 0) {
        cpuPercent = Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
      }
    }
    previousHostCpu = sample;
    return cpuPercent;
  }

  async function readFilesystem() {
    const disk = await fs.statfs(homeDir).catch(() => null);
    if (!disk) return null;
    const total = Number(disk.blocks) * Number(disk.bsize);
    const free = Number(disk.bavail) * Number(disk.bsize);
    if (!Number.isFinite(total) || total <= 0) return null;
    return { used: Math.max(0, total - free), total };
  }

  return {
    async getMetrics() {
      const [cpuPercent, memory, filesystem] = await Promise.all([
        readCpuPercent(),
        readMemory(),
        readFilesystem(),
      ]);
      return {
        cpuPercent,
        memory: memory ? { used: memory.used, total: memory.total } : null,
        filesystem,
        memorySource: memory?.source ?? null,
      };
    },
  };
}
