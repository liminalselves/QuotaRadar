import { hostProbe } from '../adapters/host.ts';
import type { Store } from '../infrastructure/store.ts';
import { formatUsage, hostDetail, hostIntervalSeconds, hostLabels, hostMetrics, usage } from '../../../../packages/shared/host.ts';
import type { HostMetric, HostReading, HostSettings, HostStatus } from '../../../../packages/shared/host.ts';

type Alerts = Partial<Record<HostMetric, { at: number; hadTargets: boolean }>>;
const interval = hostIntervalSeconds * 1000;
const alertKey = 'host-alerts';
export class HostMonitor {
  store: Store;
  probe: () => HostReading;
  latest: (HostReading & { sampledAt: string }) | null = null;
  streak = { disk: 0, memory: 0, cpu: 0 };
  constructor(store: Store, probe = hostProbe()) { this.store = store; this.probe = probe; }
  status(now = Date.now()): HostStatus | null {
    if (!this.latest) return null;
    const alerts = this.store.getValue<Alerts>(alertKey, {});
    return { ...this.latest, stale: now - Date.parse(this.latest.sampledAt) > interval * 2, active: hostMetrics.filter(id => alerts[id]) };
  }
  reset(): void {
    this.latest = null;
    this.streak = { disk: 0, memory: 0, cpu: 0 };
    this.store.setValue(alertKey, {});
    for (const id of hostMetrics) this.store.cancelPending(`host:${id}`);
  }
  // A rule change is not a recovery. Discard only alarm state for affected metrics.
  changeRules(before: HostSettings, after: HostSettings): void {
    const alerts = this.store.getValue<Alerts>(alertKey, {});
    for (const id of hostMetrics) {
      if (before.enabled === after.enabled && before[id] === after[id] && before.consecutive === after.consecutive) continue;
      this.streak[id] = 0;
      delete alerts[id];
      this.store.cancelPending(`host:${id}`);
    }
    this.store.setValue(alertKey, alerts);
  }
  check(notify: (kind: string, text: string) => void): void {
    const now = Date.now(), elapsed = this.latest ? now - Date.parse(this.latest.sampledAt) : Infinity;
    if (elapsed >= 0 && elapsed < interval) return;
    if (elapsed < 0 || elapsed > interval * 2) this.streak = { disk: 0, memory: 0, cpu: 0 };
    const reading = this.probe();
    this.latest = { ...reading, sampledAt: new Date(now).toISOString() };
    const { host, reminderHours } = this.store.settings();
    if (!host.enabled) return;
    const alerts = this.store.getValue<Alerts>(alertKey, {});
    const hasTargets = (['qq', 'telegram'] as const).some(platform => {
      const channel = this.store.channel(platform);
      return channel.enabled && channel.targets.length > 0;
    });
    for (const id of hostMetrics) {
      const value = usage(reading, id), active = alerts[id];
      if (value === null) { this.streak[id] = 0; continue; }
      const high = value >= host[id];
      // Count only consecutive samples pointing away from the current stable state.
      this.streak[id] = high !== Boolean(active) ? this.streak[id] + 1 : 0;
      const repeat = active && high && hasTargets && (!active.hadTargets || now - active.at >= reminderHours * 3600000);
      if (this.streak[id] < host.consecutive && !repeat) continue;
      const kind = `host:${id}`, detail = hostDetail(reading, id);
      const title = !high ? '恢复' : active ? '持续超限' : '告警';
      const text = `服务器${hostLabels[id]}${title} · ${formatUsage(value)}（阈值 ${host[id]}%）${detail ? `\n${detail}` : ''}`;
      this.store.transaction(() => {
        this.store.cancelPending(kind);
        if (high) alerts[id] = { at: now, hadTargets: hasTargets };
        else delete alerts[id];
        this.store.setValue(alertKey, alerts);
        if (high || active?.hadTargets || !hasTargets) notify(kind, text);
      });
      this.streak[id] = 0;
    }
  }
}
