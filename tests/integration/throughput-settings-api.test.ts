/**
 * 吞吐设置 API：自动间隔 0-24h 保存/回读/校验；读取必须使用原始 storage（避免 setting: 双前缀）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createApp } from '@/api/routes';
import { createAuthService, createPasswordHash } from '@/services/auth.service';
import { createSubscriptionService } from '@/services/subscription.service';
import { createConfigService } from '@/services/config.service';

interface ThroughputSettingsData {
  throughput_test_url: string;
  throughput_4mb_timeout_ms: number;
  throughput_10mb_timeout_ms: number;
  throughput_auto_interval_hours: number;
}

describe('吞吐设置 API', () => {
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let kv: MemoryKvAdapter;
  let repos: ReturnType<typeof createRepositories>;

  const request = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  const getSettings = async (): Promise<ThroughputSettingsData> => {
    const res = await request('/api/settings');
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: ThroughputSettingsData }).data;
  };

  beforeEach(async () => {
    kv = new MemoryKvAdapter();
    repos = createRepositories(kv);
    const { hash, salt } = await createPasswordHash('test-pass');
    await kv.put('admin:hash', JSON.stringify({ hash, salt }));
    await kv.put('admin:username', 'admin');
    const auth = createAuthService(repos.sessions, async () => ({ hash, salt }));
    app = createApp({
      repos,
      auth,
      subscriptions: createSubscriptionService(repos, async () => [], kv),
      config: createConfigService(repos, kv),
      adminPassword: 'test-pass',
      fetchRaw: async () => '',
      parseContent: async () => [],
    });
    const login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'test-pass' }),
    });
    const { data } = (await login.json()) as { data: { token: string } };
    cookie = `sub_session=${data.token}`;
  });

  it('默认自动间隔 0（关闭）', async () => {
    const d = await getSettings();
    expect(d.throughput_auto_interval_hours).toBe(0);
    expect(d.throughput_4mb_timeout_ms).toBe(10000);
    expect(d.throughput_10mb_timeout_ms).toBe(15000);
  });

  it('保存 0-24 小时并回读；吞吐 URL/超时也正确回读（回归：原始 storage 读取）', async () => {
    const put = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        throughput_test_url: 'https://example.com/10mb.bin',
        throughput_4mb_timeout_ms: 12000,
        throughput_10mb_timeout_ms: 18000,
        throughput_auto_interval_hours: 6,
      }),
    });
    expect(put.status).toBe(200);
    const d = await getSettings();
    expect(d.throughput_test_url).toBe('https://example.com/10mb.bin');
    expect(d.throughput_4mb_timeout_ms).toBe(12000);
    expect(d.throughput_10mb_timeout_ms).toBe(18000);
    expect(d.throughput_auto_interval_hours).toBe(6);

    const off = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ throughput_auto_interval_hours: 0 }),
    });
    expect(off.status).toBe(200);
    expect((await getSettings()).throughput_auto_interval_hours).toBe(0);
  });

  it('非法间隔（-1/25/小数/非数字）返回 400', async () => {
    for (const bad of [-1, 25, 1.5, 'abc']) {
      const res = await request('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ throughput_auto_interval_hours: bad }),
      });
      expect(res.status).toBe(400);
    }
  });
});
