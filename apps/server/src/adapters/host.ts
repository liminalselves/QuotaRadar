import { readFileSync, statfsSync, type StatsFs } from 'node:fs';
import { cpus, freemem, totalmem, uptime } from 'node:os';
import type { Capacity, HostReading } from '../../../../packages/shared/host.ts';

interface CpuTimes { busy: number; total: number; cores: number }
function attempt<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}
export function linuxCpu(stat: string): CpuTimes | null {
  // Guest time is already included in user/nice. Treat iowait as idle.
  const fields = /^cpu\s+(.+)$/m.exec(stat)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
  const cores = stat.match(/^cpu\d+\s/gm)?.length;
  if (!cores || fields?.length !== 8 || fields.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
  const total = fields.reduce((sum, n) => sum + n, 0);
  return { total, busy: total - fields[3] - fields[4], cores };
}
function cpuTimes(): CpuTimes | null {
  if (process.platform === 'linux') return linuxCpu(readFileSync('/proc/stat', 'utf8'));
  const processors = cpus();
  if (!processors.length) return null;
  let total = 0, busy = 0;
  for (const { times } of processors) {
    const active = times.user + times.nice + times.sys + times.irq;
    busy += active; total += active + times.idle;
  }
  return { total, busy, cores: processors.length };
}
export function cpuPercent(previous: CpuTimes | null, current: CpuTimes | null): number | null {
  if (!previous || !current || previous.cores !== current.cores) return null;
  const elapsed = current.total - previous.total, busy = current.busy - previous.busy;
  return elapsed > 0 && busy >= 0 && busy <= elapsed ? busy * 100 / elapsed : null;
}
function capacity(total: number, available: number, used = total - available): Capacity | null {
  if (!(total > 0 && available >= 0 && used >= 0 && used + available > 0 && used + available <= total && Number.isFinite(total))) return null;
  return { total, available, percent: used * 100 / (used + available) };
}
export function linuxMemory(info: string): Capacity | null {
  return capacity(Number(/^MemTotal:\s+(\d+) kB$/m.exec(info)?.[1]) * 1024, Number(/^MemAvailable:\s+(\d+) kB$/m.exec(info)?.[1]) * 1024);
}
export function diskCapacity({ blocks, bsize, bfree, bavail }: Pick<StatsFs, 'blocks' | 'bsize' | 'bfree' | 'bavail'>): Capacity | null {
  // Like df, exclude blocks reserved for root from the usage denominator.
  return capacity(blocks * bsize, Math.max(0, bavail) * bsize, (blocks - bfree) * bsize);
}
export function hostProbe(diskPath = process.cwd()): () => HostReading {
  let previous: CpuTimes | null = null;
  return () => {
    const current = attempt(cpuTimes), cpu = cpuPercent(previous, current);
    previous = current;
    return {
      cpu, cores: current?.cores ?? null, uptimeSeconds: attempt(() => Math.floor(uptime())),
      memory: attempt(() => process.platform === 'linux' ? linuxMemory(readFileSync('/proc/meminfo', 'utf8')) : capacity(totalmem(), freemem())),
      disk: attempt(() => diskCapacity(statfsSync(diskPath))),
    };
  };
}
