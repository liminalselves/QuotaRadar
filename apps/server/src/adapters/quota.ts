import { createHash } from 'node:crypto';
import type { AdapterType, ErrorKind, Provider, Quota } from '../../../../packages/shared/types.ts';
import { defaultQuotaPaths, parseLogin } from '../../../../packages/shared/types.ts';
import { add, compare, decimal, divide, subtract } from '../../../../packages/shared/amount.ts';

export class QuotaError extends Error {
  kind: ErrorKind;
  retryAfterMs: number;
  constructor(kind: ErrorKind, message: string, retryAfterMs = 0) {
    super(message); this.kind = kind; this.retryAfterMs = retryAfterMs;
  }
}
type Json = Record<string, unknown>;
function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new QuotaError('format', '接口结构不符合查询类型，请检查类型和路径');
  return value as Json;
}
function amount(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') throw new QuotaError('format', '接口额度字段不是数值');
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new QuotaError('format', '接口数值超出安全精度，请让接口返回十进制字符串');
  }
  // Non-integer JSON numbers are already binary floats (e.g. 0.30000000000000004 or 1e-7); round them to the 12-digit scale.
  try { return decimal(typeof value === 'number' && !Number.isInteger(value) ? value.toFixed(12) : value); } catch { throw new QuotaError('format', '接口额度精度或格式不受支持'); }
}
function boolean(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') throw new QuotaError('format', '无限额度或状态字段格式错误');
  return value;
}
function expiry(value: unknown): number | null {
  if (value === undefined || value === null || value === -1 || value === 0) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new QuotaError('format', '有效期字段格式错误');
  return value;
}
function endpoint(base: string, path: string): URL {
  const origin = new URL(base);
  const url = new URL(`${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`);
  if (url.origin !== origin.origin) throw new QuotaError('format', '查询路径必须属于当前供应商');
  return url;
}
function businessError(data: Json): void {
  if (data.success === false || data.code === false || (typeof data.error === 'object' && data.error !== null)) {
    throw new QuotaError('business', '供应商拒绝查询，请检查凭据、令牌状态或接口类型');
  }
}
// Account-level endpoints reject sk- model keys; say which credential they need instead of a generic 401.
const unauthorizedHints: Partial<Record<AdapterType, string>> = {
  'newapi-account': '凭据无效：需要站点“安全设置”里创建的访问令牌（nap_ 开头，含 profile:read 权限），sk- 模型 Key 不能查账户余额',
  'tkeapi-wallet': '登录成功但站点拒绝读取余额，请核对账号状态',
};
// Login sessions live only in memory, keyed by site and credential so a replaced credential never reuses an old session.
const sessions = new Map<string, string>();
// A rejected login is not retried for an hour: the scheduler would otherwise hammer the account with a wrong password.
const rejectedLogins = new Map<string, number>();
const loginPauseMs = 3600000;
const sessionId = (origin: string, secret: string) => createHash('sha256').update(`${origin}\n${secret}`).digest('hex');
export type Fetcher = typeof fetch;
export async function queryQuota(provider: Provider, secret: string, fetcher: Fetcher = fetch, now = new Date()): Promise<Quota> {
  const base = new URL(provider.baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json', ...provider.headers };
  const request = async (path: string, method = 'GET', body?: object, bearer = secret): Promise<Json> => {
    const url = endpoint(provider.baseUrl, path);
    const h = { ...headers };
    if (body) {
      h['Content-Type'] = 'application/json'; h.Origin = base.origin;
      h.Referer = `${provider.baseUrl.replace(/\/$/, '')}/token-cx`; h['User-Agent'] = 'Mozilla/5.0 QuotaRadar/0.1';
    } else h.Authorization = `Bearer ${bearer}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      try {
        response = await fetcher(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined,
          redirect: 'error', signal: AbortSignal.timeout(provider.timeoutMs) });
      } catch {
        if (attempt === 0) continue;
        throw new QuotaError('network', '无法连接供应商或请求超时，请检查地址和网络');
      }
      if (response.status === 401 || response.status === 403) throw new QuotaError('unauthorized', unauthorizedHints[provider.adapter] ?? '凭据无效或没有查询权限');
      if (response.status === 404) throw new QuotaError('not_found', '查询接口不存在，请检查接口类型和路径');
      if (response.status === 429) {
        const retry = response.headers.get('retry-after');
        const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : null;
        const wait = seconds !== null ? seconds * 1000 : Math.max(0, Date.parse(retry ?? '') - Date.now());
        throw new QuotaError('rate_limit', '供应商请求限流，稍后再试', Number.isFinite(wait) && wait > 0 ? wait : 60000);
      }
      if (!response.ok) {
        if (response.status >= 500 && attempt === 0) continue;
        throw new QuotaError(response.status >= 500 ? 'server' : 'business', `供应商返回 HTTP ${response.status}`);
      }
      let data: Json;
      try { data = object(await response.json()); }
      catch { throw new QuotaError('format', '接口未返回有效 JSON，请检查站点地址或查询路径'); }
      businessError(data); return data;
    }
    throw new QuotaError('network', '查询未完成');
  };
  const common = { unit: provider.unit, scope: provider.scope, status: '未知', active: null,
    expiresAt: null, period: null } as const;
  if (provider.adapter === 'openai-billing') {
    const end = now.toISOString().slice(0, 10);
    const start = new Date(now.getTime() - provider.windowDays * 86400000).toISOString().slice(0, 10);
    const subscription = await request(provider.paths.subscription || '/v1/dashboard/billing/subscription');
    const usagePath = provider.paths.usage || '/v1/dashboard/billing/usage';
    const params = new URLSearchParams({ start_date: start, end_date: end });
    const usage = await request(`${usagePath}${usagePath.includes('?') ? '&' : '?'}${params}`);
    const total = amount(subscription.soft_limit_usd);
    const rawUsed = amount(usage.total_usage);
    if (total === null || rawUsed === null) throw new QuotaError('format', 'Billing 接口缺少总额度或用量，不能生成余额');
    const used = divide(rawUsed, '100');
    return { ...common, total, used, remaining: subtract(total, used), unlimited: false,
      accuracy: provider.billingWindowConfirmed ? 'confirmed' : 'estimated', period: { start, end },
      raw: { total, total_usage: rawUsed }, status: '查询成功' };
  }
  const path = provider.paths.quota || defaultQuotaPaths[provider.adapter];
  const convert = (n: string | null) => n === null ? null : divide(n, provider.unitsPerDollar);
  if (provider.adapter === 'newapi-account') {
    const data = object((await request(path)).data);
    const remainingRaw = amount(data.quota), usedRaw = amount(data.used_quota);
    if (remainingRaw === null) throw new QuotaError('format', '响应中没有账户余额字段 quota');
    const enabled = data.status === undefined ? null : data.status === 1;
    return { ...common, total: usedRaw === null ? null : convert(add(remainingRaw, usedRaw)), used: convert(usedRaw),
      remaining: convert(remainingRaw), unlimited: false, accuracy: 'confirmed', active: enabled,
      status: enabled === false ? '账户已停用' : '查询成功', raw: { quota: remainingRaw, used_quota: usedRaw } };
  }
  if (provider.adapter === 'tkeapi-token') {
    const data = await request(path);
    const unlimited = boolean(data.unlimited_quota) ?? false;
    const usedRaw = amount(data.used_balance), remainingRaw = unlimited ? null : amount(data.remain_balance);
    if (!unlimited && remainingRaw === null) throw new QuotaError('format', '响应中没有令牌余额字段 remain_balance');
    return { ...common, total: remainingRaw === null || usedRaw === null ? null : convert(add(remainingRaw, usedRaw)),
      used: convert(usedRaw), remaining: convert(remainingRaw), unlimited, accuracy: 'confirmed', status: '查询成功',
      raw: { remain_balance: remainingRaw, used_balance: usedRaw, unlimited_quota: unlimited } };
  }
  if (provider.adapter === 'tkeapi-wallet') {
    const login = parseLogin(secret);
    if (!login) throw new QuotaError('unauthorized', '凭据格式应为“用户名:密码”，请重新填写');
    const id = sessionId(base.origin, secret);
    const signIn = async (): Promise<string> => {
      const until = rejectedLogins.get(id) ?? 0;
      if (until > Date.now()) throw new QuotaError('unauthorized', `登录曾被站点拒绝，约 ${Math.ceil((until - Date.now()) / 60000)} 分钟后再试；修改凭据后会立即重试`);
      let data: Json;
      try { data = await request('/api/v1/auth/login', 'POST', { username: login.username, password: login.password, login_type: 'username' }); }
      catch (error) {
        if (error instanceof QuotaError && error.kind === 'unauthorized') {
          rejectedLogins.set(id, Date.now() + loginPauseMs);
          throw new QuotaError('unauthorized', '登录被站点拒绝（账号或密码错误，或账号已停用），1 小时内不再自动重试；修改凭据后会立即重试');
        }
        throw error;
      }
      if (data.require_totp || data.need_select) throw new QuotaError('business', '该账号开启了两步验证或需要选择账号，无法自动登录');
      if (typeof data.token !== 'string' || !data.token) throw new QuotaError('format', '登录响应中没有会话令牌');
      rejectedLogins.delete(id); sessions.set(id, data.token);
      return data.token;
    };
    const readWallet = async (): Promise<Json> => {
      const cached = sessions.get(id);
      if (cached) {
        try { return await request(path, 'GET', undefined, cached); }
        catch (error) { if (!(error instanceof QuotaError && error.kind === 'unauthorized')) throw error; sessions.delete(id); }
      }
      return request(path, 'GET', undefined, await signIn());
    };
    const data = await readWallet();
    const balance = amount(data.balance);
    if (balance === null) throw new QuotaError('format', '响应中没有账号余额字段 balance');
    // Same formula as the site's own "remaining credit": cash balance plus any positive gift balance and credit line.
    const positive = (value: string | null) => value !== null && compare(value, '0') > 0 ? value : '0';
    const gift = amount(data.gift_balance), credit = amount(data.credit_limit), usedRaw = amount(data.total_consumption);
    return { ...common, total: null, used: convert(usedRaw), remaining: convert(add(add(balance, positive(gift)), positive(credit))),
      unlimited: false, accuracy: 'confirmed', status: compare(balance, '0') < 0 ? '现金余额为负' : '查询成功',
      raw: { balance, gift_balance: gift, credit_limit: credit, total_consumption: usedRaw } };
  }
  if (provider.adapter === 'aurora-points') {
    const data = await request(path);
    const points = amount(data.points);
    if (points === null) throw new QuotaError('format', '响应中没有积分字段 points');
    return { ...common, total: null, used: null, remaining: convert(points), unlimited: false, accuracy: 'confirmed',
      status: '查询成功', raw: { points } };
  }
  const root = provider.adapter === 'newapi-cx'
    ? await request(path, 'POST', { token: secret })
    : await request(path);
  const data = object(root.data);
  const cx = provider.adapter === 'newapi-cx';
  const quota = cx ? object(data.quota) : data;
  const unlimited = boolean(quota.unlimited_quota) ?? false;
  const totalRaw = amount(quota.total_granted), usedRaw = amount(quota.total_used), remainingRaw = amount(quota.total_available);
  if (!unlimited && totalRaw === null && usedRaw === null && remainingRaw === null) throw new QuotaError('format', '响应中没有可识别的额度字段');
  const status = cx && data.status ? object(data.status) : {};
  const time = cx && data.time ? object(data.time) : {};
  return { ...common, total: unlimited ? null : convert(totalRaw), used: convert(usedRaw),
    remaining: unlimited ? null : convert(remainingRaw), unlimited, accuracy: 'confirmed',
    status: typeof status.description === 'string' ? status.description.slice(0, 80) : '查询成功',
    active: boolean(status.is_active), expiresAt: expiry(cx ? time.expires_at : data.expires_at),
    raw: { total_granted: totalRaw, total_used: usedRaw, total_available: remainingRaw, unlimited_quota: unlimited } };
}
