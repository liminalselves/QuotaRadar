export const hostMetrics = ['disk', 'memory', 'cpu'] as const;
export type HostMetric = typeof hostMetrics[number];
export const hostLabels = { disk: '磁盘', memory: '内存', cpu: 'CPU' };
export const hostIntervalSeconds = 30;
export interface HostSettings {
  enabled: boolean; consecutive: number; disk: number; memory: number; cpu: number;
}
export interface Capacity { percent: number; available: number; total: number }
export interface HostReading {
  disk: Capacity | null; memory: Capacity | null; cpu: number | null;
  cores: number | null; uptimeSeconds: number | null;
}
export interface HostStatus extends HostReading {
  sampledAt: string; stale: boolean; active: HostMetric[];
}
export function usage(reading: HostReading, metric: HostMetric): number | null {
  return metric === 'cpu' ? reading.cpu : reading[metric]?.percent ?? null;
}
export function hostState(status: HostStatus, rules: HostSettings, id: HostMetric): string {
  const value = usage(status, id), active = status.active.includes(id);
  if (value === null) return active ? '告警未解除' : '';
  if (value < rules[id]) return active ? '确认恢复中' : '';
  return active ? '告警中' : '达到阈值';
}
export function formatUsage(percent: number | null): string {
  // Do not round a below-threshold reading up to an integer alarm boundary.
  return percent === null ? '暂无数据' : `${Math.floor(percent * 10) / 10}%`;
}
function bytes(value: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${Number(value.toFixed(2))} ${units[index]}`;
}
export function hostDetail(reading: HostReading, metric: HostMetric): string {
  if (metric === 'cpu') return reading.cores ? `${reading.cores} 个逻辑核` : '';
  const capacity = reading[metric];
  return capacity ? `可用 ${bytes(capacity.available)} / 共 ${bytes(capacity.total)}` : '';
}
export function formatUptime(seconds: number | null): string {
  if (seconds === null) return '未知';
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds / 3600) % 24;
  return `${days ? `${days} 天 ` : ''}${hours} 小时 ${Math.floor(seconds / 60) % 60} 分钟`;
}
