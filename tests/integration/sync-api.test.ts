import { describe, it, expect } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createApp } from '@/api/routes';
import { createAuthService, createPasswordHash } from '@/services/auth.service';
import { createConfigService } from '@/services/config.service';
import { createSubscriptionService } from '@/services/subscription.service';
import { SYNC_TOKEN_KEY, SYNC_PEER_URL_KEY } from '@/services/sync.service';

async function makeApp(token?: string) {
  const kv = new MemoryKvAdapter();
  const repos = createRepositories(kv);
  const { hash, salt } = await createPasswordHash('test-pass');
  await kv.put('admin:hash', JSON.stringify({ hash, salt }));
  if (token !== undefined) await repos.settings.set(SYNC_TOKEN_KEY, token);
  const auth = createAuthService(repos.sessions, async () => ({ hash, salt }));
  const app = createApp({
    repos,
    auth,
    subscriptions: createSubscriptionService(repos, async () => [], kv),
    config: createConfigService(repos, kv),
    adminPassword: 'test-pass',
    fetchRaw: async () => '',
    parseContent: async () => [],
  });
  const login = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pass' }) });
  const loginJson = await login.json() as { data: { token: string } };
  return { app, cookie: { Cookie: `sub_session=${loginJson.data.token}` }, kv, repos };
}

describe('sync API', () => {
  it('ingest 未配置哈希 → 403；错误哈希 → 401；正确哈希接收空 payload → 200', async () => {
    const none = await makeApp();
    const r0 = await none.app.request('/api/sync/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1, health: [], throughput: [] }) });
    expect(r0.status).toBe(403);
    const r1 = await none.app.request('/api/sync/token', { method: 'POST' });
    expect(r1.status).toBe(401);

    const receiver = await makeApp('pair-hash');
    const app = receiver.app;
    const bad = await app.request('/api/sync/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Token': 'wrong' }, body: JSON.stringify({ version: 1, health: [], throughput: [] }) });
    expect(bad.status).toBe(401);
    const ok = await app.request('/api/sync/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Token': 'pair-hash' }, body: JSON.stringify({ version: 1, health: [], throughput: [] }) });
    expect(ok.status).toBe(200);
    const json = await ok.json() as { success: boolean; data: { healthAccepted: number; throughputAccepted: number; nodesAccepted: number } };
    expect(json.success).toBe(true);
    expect(json.data.healthAccepted).toBe(0);
    expect(json.data.nodesAccepted).toBe(0);
    const histRaw = await receiver.kv.get('sync:history');
    expect(histRaw).toBeTruthy();
    const hist = JSON.parse(histRaw!) as Array<{ type: string; ok: boolean; timestamp: number }>;
    expect(hist[0].type).toBe('receive');
    expect(hist[0].ok).toBe(true);
  });

  it('token 接口需登录；设置读取包含 sync 字段；push 未配置地址时返回 502', async () => {
    const { app, cookie } = await makeApp();
    const t = await app.request('/api/sync/token', { method: 'POST', headers: cookie });
    expect(t.status).toBe(200);
    const tj = await t.json() as { data: { token: string } };
    expect(tj.data.token.length).toBeGreaterThan(20);
    const s = await app.request('/api/settings', { headers: cookie });
    expect(s.status).toBe(200);
    const sj = await s.json() as { data: { sync_peer_url: string; sync_token: string; sync_auto_push: boolean; sync_history: unknown[] } };
    expect(sj.data.sync_peer_url).toBe('');
    expect(sj.data.sync_auto_push).toBe(true);
    expect(Array.isArray(sj.data.sync_history)).toBe(true);

    // 回归：settings GET 必须读到已保存的同步配置（曾因 SettingsRepository 再拼 setting: 前缀读成空）
    const saved = await makeApp();
    await saved.repos.settings.set(SYNC_PEER_URL_KEY, 'vps.example.com');
    await saved.repos.settings.set(SYNC_TOKEN_KEY, 'pair-hash-2');
    const s2 = await saved.app.request('/api/settings', { headers: saved.cookie });
    const sj2 = await s2.json() as { data: { sync_peer_url: string; sync_token: string } };
    expect(sj2.data.sync_peer_url).toBe('vps.example.com');
    expect(sj2.data.sync_token).toBe('pair-hash-2');
    const p = await app.request('/api/sync/push', { method: 'POST', headers: cookie });
    expect(p.status).toBe(502);
  });
});
