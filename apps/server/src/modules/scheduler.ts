import { randomUUID } from 'node:crypto';
import { Store } from '../infrastructure/store.ts';
import { RefreshService } from './refresh.ts';
import { Commands, splitMessage } from './commands.ts';
import { DeliveryError, type DeliveryTarget } from './delivery.ts';
export { DeliveryError, type DeliveryTarget };
export class Scheduler {
  store: Store; refresh: RefreshService; commands: Commands;
  deliver: (target: DeliveryTarget, text: string) => Promise<void>;
  timer: ReturnType<typeof setInterval> | undefined;
  busy = false; stopped = false; current: Promise<void> | null = null;
  constructor(store: Store, refresh: RefreshService, commands: Commands, deliver: Scheduler['deliver']) {
    this.store = store; this.refresh = refresh; this.commands = commands; this.deliver = deliver;
  }
  get host() { return this.commands.host; }
  checkHost(): void {
    this.host.check((kind, text) => this.event(null, kind, `${text}\n采样：${this.commands.time(new Date().toISOString())}`));
  }
  start(): void {
    this.stopped = false;
    this.checkHost();
    this.timer = setInterval(() => {
      if (this.stopped) return;
      const work = this.tick().catch(() => undefined);
      if (!this.current) this.current = work.finally(() => { this.current = null; });
    }, 10000);
    this.timer.unref();
  }
  async stop(): Promise<void> { this.stopped = true; clearInterval(this.timer); await this.current; }
  event(keyId: string | null, kind: string, text: string): void {
    const now = new Date().toISOString();
    this.store.saveNotification({ id: randomUUID(), keyId, kind, text, createdAt: now, state: 'pending', attempts: 0, nextAt: now });
  }
  async tick(): Promise<void> {
    if (this.refresh.paused) return;
    this.checkHost();
    if (this.busy) return;
    this.busy = true;
    try {
      const settings = this.store.settings(), now = Date.now();
      const last = this.store.getValue('lastScheduled', 0);
      if (now - last >= settings.refreshMinutes * 60000) {
        this.refresh.start(this.store.keys().map(k => k.id), 'schedule'); this.store.setValue('lastScheduled', now);
      }
      this.evaluateAlerts();
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
      const part = (type: string) => parts.find(p => p.type === type)?.value ?? '';
      const date = `${part('year')}-${part('month')}-${part('day')}`, time = `${part('hour')}:${part('minute')}`;
      if (settings.dailyEnabled && time >= settings.dailyTime && this.store.getValue('lastDaily', '') !== date) {
        const keys = this.store.views().filter(k => k.enabled);
        this.event(null, 'daily', `QuotaRadar 每日摘要 · ${date}\n${keys.length ? keys.map(k => this.commands.line(k)).join('\n\n') : '暂无 Key'}`);
        this.store.setValue('lastDaily', date);
      }
      if (now - this.store.getValue('lastPrune', 0) >= 86400000) { this.store.prune(); this.store.setValue('lastPrune', now); }
      await this.flush();
    } finally { this.busy = false; }
  }
  evaluateAlerts(): void {
    const settings = this.store.settings();
    for (const key of this.store.views()) {
      if (!key.enabled || !this.store.provider(key.providerId)?.enabled) continue;
      const q = key.latest, now = Date.now(), provider = this.store.provider(key.providerId)!;
      const failures = this.store.tasks(key.id).filter(t => ['success', 'failed'].includes(t.state) && t.keyRevision === key.revision && t.providerVersion === provider.version);
      let consecutive = 0;
      for (const task of failures) { if (task.state !== 'failed') break; consecutive++; }
      const state = failures[0]?.errorKind === 'unauthorized' && failures[0].state === 'failed' ? 'unauthorized'
        : q?.active === false ? 'disabled'
        : q?.expiresAt !== null && q?.expiresAt !== undefined && q.expiresAt * 1000 < now ? 'expired'
        : consecutive >= settings.failureThreshold ? 'failure'
        : key.low && !key.stale ? 'low' : 'normal';
      const id = `alert:${key.id}`;
      const saved = this.store.getValue<{ state: string; at: number; low?: boolean; revision?: number; providerVersion?: number }>(id, { state: 'normal', at: 0 });
      const old = saved.revision !== undefined && (saved.revision !== key.revision || saved.providerVersion !== provider.version) ? { state: 'normal', at: 0, low: false } : saved;
      let low = old.low ?? old.state === 'low';
      if (state === 'normal') {
        if (!q || key.stale || (!q.unlimited && q.remaining === null) || failures[0]?.state === 'failed') continue;
        low = false;
      }
      const notify = state !== 'normal' && (state === 'low' ? !low : state !== old.state || now - old.at >= settings.reminderHours * 3600000);
      if (notify) {
        const labels: Record<string, string> = { unauthorized: '凭据无效或无查询权限', disabled: '令牌已停用', expired: '令牌已过期', failure: `连续 ${consecutive} 次查询失败`, low: '低额度提醒' };
        this.event(key.id, state, `${labels[state]}\n${this.commands.line(key)}`);
      }
      low ||= state === 'low';
      if (notify || state !== old.state || low !== saved.low || saved.revision !== key.revision || saved.providerVersion !== provider.version) {
        this.store.setValue(id, { state, at: notify ? now : old.at, low, revision: key.revision, providerVersion: provider.version });
      }
    }
  }
  async flush(): Promise<void> {
    const targets: DeliveryTarget[] = (['telegram', 'qq'] as const).flatMap(platform => {
      const channel = this.store.channel(platform);
      return channel.enabled ? channel.targets.map(t => ({ ...t, platform })) : [];
    });
    for (const event of this.store.pendingNotifications()) {
      // A recovery or settings change can supersede an alarm while delivery is in flight.
      const cancelled = () => event.kind.startsWith('host:') && !this.store.isPending(event.id);
      if (Date.parse(event.nextAt) > Date.now() || cancelled()) continue;
      if (!targets.length || (event.keyId && !this.store.key(event.keyId))) { this.store.saveNotification({ ...event, state: 'skipped' }); continue; }
      const delivered = this.store.getValue<string[]>(`delivered:${event.id}`, []);
      const parts = splitMessage(event.text), visited = new Set<string>();
      let failed = false, retry = false, retryAfterMs = 0, unconfirmed = false;
      for (const target of targets) {
        if (cancelled()) break;
        const id = `${target.platform}:${target.kind}:${target.id}`;
        if (visited.has(id)) continue;
        visited.add(id);
        if (delivered.includes(`unconfirmed:${id}`)) { unconfirmed = true; continue; }
        if (delivered.includes(`failed:${id}`)) { failed = true; continue; }
        if (delivered.includes(id)) continue;
        try {
          for (const [index, part] of parts.entries()) {
            const partId = `${id}:${index}`;
            if (delivered.includes(partId)) continue;
            await this.deliver(target, part);
            delivered.push(partId); this.store.setValue(`delivered:${event.id}`, delivered);
          }
          delivered.push(id); this.store.setValue(`delivered:${event.id}`, delivered);
        } catch (error) {
          // An unconfirmed send was handed to the platform; never resend it, and do not report it as a failure.
          if (error instanceof DeliveryError && error.unconfirmed) { unconfirmed = true; delivered.push(`unconfirmed:${id}`); this.store.setValue(`delivered:${event.id}`, delivered); continue; }
          failed = true;
          if (error instanceof DeliveryError && !error.retryable) delivered.push(`failed:${id}`);
          else { retry = true; retryAfterMs = Math.max(retryAfterMs, error instanceof DeliveryError ? error.retryAfterMs : 0); }
          this.store.setValue(`delivered:${event.id}`, delivered);
        }
      }
      if (cancelled()) continue;
      const attempts = event.attempts + 1;
      this.store.saveNotification({ ...event, attempts, state: failed ? (retry && attempts < 3 ? 'pending' : 'failed') : unconfirmed ? 'unconfirmed' : 'sent', nextAt: new Date(Date.now() + Math.max(retryAfterMs, 60000 * attempts)).toISOString() });
    }
  }
}
