import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../apps/server/src/infrastructure/store.ts';
import { Vault } from '../apps/server/src/infrastructure/vault.ts';
import { Commands } from '../apps/server/src/modules/commands.ts';
import { Scheduler } from '../apps/server/src/modules/scheduler.ts';
import { HostMonitor } from '../apps/server/src/modules/host.ts';
import { RefreshService } from '../apps/server/src/modules/refresh.ts';
import { cpuPercent, diskCapacity, linuxCpu, linuxMemory } from '../apps/server/src/adapters/host.ts';
import { hostIntervalSeconds, type HostReading } from '../packages/shared/host.ts';
import { channelDefaults, defaultSettings } from '../packages/shared/types.ts';

const interval = hostIntervalSeconds * 1000;
const capacity = (percent: number) => ({ total: 100 * 1024 ** 3, available: (100 - percent) * 1024 ** 3, percent });
const channel = { ...channelDefaults('qq'), enabled: true, allowedUsers: ['1'], allowedGroups: ['2'], targets: [{ kind: 'private' as const, id: '1' }] };
function fixture(t: TestContext, consecutive = 2) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1) });
  const store = new Store(':memory:', new Vault(undefined, randomBytes(32))), refresh = new RefreshService(store);
  const reading: HostReading = { disk: capacity(85), memory: capacity(50), cpu: 12, cores: 4, uptimeSeconds: 90300 };
  store.setValue('settings', { ...defaultSettings, host: { ...defaultSettings.host, consecutive } });
  store.saveChannel(channel);
  const sent: string[] = [];
  const start = () => new Scheduler(store, refresh, new Commands(store, refresh, new HostMonitor(store, () => ({ ...reading }))), async (_, text) => { sent.push(text); });
  const scheduler = start();
  const next = async (ms = interval) => { t.mock.timers.tick(ms); await scheduler.tick(); };
  t.after(async () => { await scheduler.stop(); await refresh.close(); store.close(); });
  return { store, scheduler, sent, reading, start, next };
}

test('Linux CPU 取两次全核差值，排除等待和重复的 guest 时间，首帧与计数器重置不报零', () => {
  const read = (fields: string) => linuxCpu(`cpu  ${fields}\ncpu0 1 2\ncpu1 3 4\nintr 1`);
  const a = read('100 0 0 100 0 0 0 0 50 0'), b = read('110 0 10 150 20 5 5 0 60 0');
  assert.equal(a?.cores, 2); assert.equal(cpuPercent(a, b), 30);
  assert.equal(cpuPercent(null, a), null); assert.equal(cpuPercent(b, a), null); assert.equal(cpuPercent(a, a), null);
  assert.equal(read('100 -1 0 2 0 0 0 0'), null); assert.equal(read('missing'), null);
});
test('Linux 内存使用可用量，磁盘排除保留块，缺少或矛盾的读数不参与告警', () => {
  assert.deepEqual(linuxMemory('MemTotal:  1000 kB\nMemFree:  20 kB\nMemAvailable:  400 kB\n'), { total: 1024000, available: 409600, percent: 60 });
  assert.equal(linuxMemory('MemTotal: 10 kB\nMemFree: 0 kB'), null);
  assert.equal(linuxMemory('MemTotal: 10 kB\nMemAvailable: 12 kB'), null);
  assert.deepEqual(diskCapacity({ bsize: 4096, blocks: 110, bfree: 30, bavail: 20 }), { total: 450560, available: 81920, percent: 80 });
  assert.equal(diskCapacity({ bsize: 1, blocks: 0, bfree: 0, bavail: 0 }), null);
});
test('无 Key 也独立巡检，按采样而非调用次数计数；抖动、采样缺失和长间隔打断连续计数', async t => {
  const { scheduler, next, reading, sent, store } = fixture(t);
  await scheduler.tick(); await scheduler.tick(); await next(10000); assert.deepEqual(sent, []);
  reading.disk = capacity(84); await next(); reading.disk = capacity(86); await next();
  reading.disk = null; await next(); reading.disk = capacity(85); await next(); await next(3 * interval);
  assert.equal(sent.length, 0);
  await next(); assert.equal(sent.length, 1); assert.match(sent[0], /磁盘告警.*85%.*阈值 85%[\s\S]*可用 15 GiB/);
  reading.disk = null; reading.cpu = 99; reading.memory = capacity(90); await next(); await next();
  assert.equal(sent.length, 3); assert.deepEqual(scheduler.host.status()?.active, ['disk', 'memory', 'cpu']);
  reading.disk = capacity(0); await next(); assert.match(scheduler.commands.hostReport(), /磁盘 0%（确认恢复中）/);
  await next(); assert.match(sent[3], /磁盘恢复/); assert.deepEqual(scheduler.host.status()?.active, ['memory', 'cpu']);
  reading.disk = capacity(98); await next(); await next(); assert.match(sent[4], /磁盘告警/);
  assert.equal(store.tasks().length, 0); assert.equal(store.notifications().length, 5);
});
test('跨重启保留告警，持续超限按提醒间隔重发；无目标时记录并在有目标后补发当前异常', async t => {
  const { scheduler, store, sent, start, next } = fixture(t, 1);
  store.saveChannel({ ...channel, targets: [] }); await scheduler.tick();
  assert.equal(store.notifications()[0].state, 'skipped'); await next(); assert.equal(store.notifications().length, 1);
  store.saveChannel(channel); await next(); assert.equal(sent.length, 1);
  store.prune(); const restarted = start(); await restarted.tick(); assert.equal(sent.length, 1);
  t.mock.timers.tick(defaultSettings.reminderHours * 3600000); await restarted.tick();
  assert.equal(sent.length, 2); assert.match(sent[1], /持续超限/);
  await restarted.stop();
});
test('恢复取消未发出的旧告警，不因一次失败而在恢复后重发', async t => {
  const { scheduler, store, reading, next } = fixture(t, 1);
  const calls: string[] = [];
  scheduler.deliver = async (_, text) => { calls.push(text); if (calls.length === 1) throw new Error('fixture'); };
  await scheduler.tick(); assert.equal(store.notifications()[0].state, 'pending');
  reading.disk = capacity(30); await next(); await next(120000);
  assert.deepEqual(store.notifications().map(n => n.state), ['sent', 'cancelled']);
  assert.equal(calls.length, 2); assert.match(calls[1], /磁盘恢复/);
});
test('慢目标不阻止继续采样，越过恢复事件的旧投递不再发往下一个目标', async t => {
  const { scheduler, store, reading, next } = fixture(t, 1);
  store.saveChannel({ ...channel, targets: [...channel.targets, { kind: 'private', id: '2' }] });
  let finish!: () => void;
  const calls: string[] = [];
  scheduler.deliver = async (target, text) => { calls.push(`${target.id}:${text}`); if (calls.length === 1) await new Promise<void>(resolve => { finish = resolve; }); };
  const sending = scheduler.tick(); reading.disk = capacity(30); await next(); finish(); await sending;
  assert.equal(store.notifications()[1].state, 'cancelled'); await scheduler.tick();
  assert.equal(calls.length, 3); assert.match(calls[0], /^1:服务器磁盘告警/); assert.match(calls[2], /^2:服务器磁盘恢复/);
});
test('运维命令沿用用户、群和 Bot 用户名过滤，只查询现有采样，过期与未知明确标注', async t => {
  const { scheduler, store, reading } = fixture(t);
  const replies: string[] = [];
  store.saveChannel({ ...channel, platform: 'telegram' });
  const ask = (text: string, userId = '1', groupId = '2', platform: 'qq' | 'telegram' = 'qq') => scheduler.commands.handle(
    { platform, userId, groupId, text, botUsername: 'fixture_bot' }, async reply => { replies.push(reply); });
  await ask('/server', '9'); await ask('服务器状态', '1', '9'); await ask('/server@other', '1', '2', 'telegram'); assert.equal(replies.length, 0);
  await ask('/status'); assert.match(replies[0], /QuotaRadar 正在运行[\s\S]*等待首次采样/);
  reading.cpu = null; await scheduler.tick();
  await ask('/server@Fixture_Bot', '1', '2', 'telegram'); await ask('服务器状态');
  assert.equal(replies[1], replies[2]); assert.match(replies[1], /已运行 1 天 1 小时 5 分钟[\s\S]*磁盘 85%[\s\S]*内存 50%[\s\S]*CPU 暂无数据/);
  t.mock.timers.tick(interval * 3); await ask('/status'); assert.match(replies[3], /Key 0\/0[\s\S]*采样已过期/);
  await ask('/help'); assert.match(replies[4], /\/server/); assert.equal(store.notifications().length, 0);
});
