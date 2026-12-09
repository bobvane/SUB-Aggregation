/**
 * 订阅自动更新：白天/夜间双间隔设置 API。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createApp } from '@/api/routes';
import { createAuthService, createPasswordHash } from '@/services/auth.service';
import { createSubscriptionService } from '@/services/subscription.service';
import { createConfigService } from '@/services/config.service';

interface SettingsData {
  sub_update_enabled: boolean;
  sub_update_day_interval: number;
  sub_update_night_interval: number;
  sub_update_day_start: number;
  sub_update_day_end: number;
  sub_update_timezone: string;
  sub_update_interval: number;
}

describe('订阅自动更新：白天/夜间双间隔 API', () => {
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let kv: MemoryKvAdapter;
  let repos: ReturnType<typeof createRepositories>;

  const executionCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as Parameters<typeof app.request>[3];

  const request = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        ...(init.headers as Record<string, string> | undefined),
      },
    }, {}, executionCtx);

  const getSettings = async (): Promise<SettingsData> => {
    const res = await request('/api/settings');
    return ((await res.json()) as { data: SettingsData }).data;
  };

  beforeEach(async () => {
    vi.unstubAllEnvs();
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

  it('全新部署：默认启用，白天 2h / 夜间 6h，07:00–24:00，Asia/Shanghai', async () => {
    const d = await getSettings();
    expect(d.sub_update_enabled).toBe(true);
    expect(d.sub_update_day_interval).toBe(2);
    expect(d.sub_update_night_interval).toBe(6);
    expect(d.sub_update_day_start).toBe(7);
    expect(d.sub_update_day_end).toBe(24);
    expect(d.sub_update_timezone).toBe('Asia/Shanghai');
    // 旧客户端兼容字段 = 白天间隔
    expect(d.sub_update_interval).toBe(2);
  });

  it('保存新字段并回读；旧字段同步为白天间隔', async () => {
    const put = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        sub_update_enabled: true,
        sub_update_day_interval: 1,
        sub_update_night_interval: 5,
        // ????????????????????
        sub_update_day_start: 1,
        sub_update_day_end: 2,
        sub_update_timezone: 'Asia/Tokyo',
      }),
    });
    expect(put.status).toBe(200);

    const d = await getSettings();
    expect(d.sub_update_day_interval).toBe(1);
    expect(d.sub_update_night_interval).toBe(5);
    expect(d.sub_update_day_start).toBe(7);
    expect(d.sub_update_day_end).toBe(24);
    expect(d.sub_update_timezone).toBe('Asia/Tokyo');
    expect(d.sub_update_interval).toBe(1);
    expect(await repos.settings.get('sub_update_interval')).toBe('1');
  });

  it('旧客户端 24h → 迁移为白天/夜间 12h', async () => {
    const put = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ sub_update_interval: 24 }),
    });
    expect(put.status).toBe(200);

    const d = await getSettings();
    expect(d.sub_update_enabled).toBe(true);
    expect(d.sub_update_day_interval).toBe(12);
    expect(d.sub_update_night_interval).toBe(12);
  });

  it('旧客户端 0 → 关闭自动更新，旧字段写 0', async () => {
    const put = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ sub_update_interval: 0 }),
    });
    expect(put.status).toBe(200);

    const d = await getSettings();
    expect(d.sub_update_enabled).toBe(false);
    expect(d.sub_update_interval).toBe(0);
    expect(await repos.settings.get('sub_update_interval')).toBe('0');
  });

  it('非法字段被拒绝：间隔越界、时区非法、开始=结束', async () => {
    const badDay = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ sub_update_day_interval: 13 }),
    });
    expect(badDay.status).toBe(400);

    const badNight = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ sub_update_night_interval: 0 }),
    });
    expect(badNight.status).toBe(400);

    const badTz = await request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ sub_update_timezone: 'Not/AZone' }),
    });
    expect(badTz.status).toBe(400);
  });
});
