/**
 * 单元测试 - 订阅自动更新的「间隔小时」判定（v2.31.2）
 * 由「每天固定时刻（北京时间 0-23 点）」改为「每隔 N 小时」：0 = 不更新，1-24 = 间隔小时数。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { isSubAutoUpdateDue, runScheduled } from '@/app';
import type { Env } from '@/app';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';

const H = 3_600_000;
const NOW = Date.UTC(2026, 8, 26, 10, 0, 0); // 18:00 Asia/Shanghai（白天）
const NIGHT_NOW = Date.UTC(2026, 8, 26, 17, 0, 0); // 01:00 Asia/Shanghai（夜间）

describe('isSubAutoUpdateDue', () => {
  it('0 或非法值 = 不更新', () => {
    expect(isSubAutoUpdateDue(0, 0, NOW)).toBe(false);
    expect(isSubAutoUpdateDue(25, 0, NOW)).toBe(false);
    expect(isSubAutoUpdateDue(1.5, 0, NOW)).toBe(false);
    expect(isSubAutoUpdateDue(NaN, 0, NOW)).toBe(false);
  });

  it('从未更新过 → 立刻执行', () => {
    expect(isSubAutoUpdateDue(24, 0, NOW)).toBe(true);
  });

  it('未到间隔不执行，满间隔执行', () => {
    expect(isSubAutoUpdateDue(6, NOW - 5 * H, NOW)).toBe(false);
    expect(isSubAutoUpdateDue(6, NOW - 6 * H, NOW)).toBe(true);
  });

  it('整点 tick 差几十秒也算到点（否则 24 小时间隔会逐日漂移）', () => {
    expect(isSubAutoUpdateDue(24, NOW - 24 * H + 30_000, NOW)).toBe(true);
  });
});

describe('runScheduled - 订阅自动更新', () => {
  let kv: MemoryKvAdapter;
  let repos: ReturnType<typeof createRepositories>;
  const env = {} as Env;

  beforeEach(() => {
    kv = new MemoryKvAdapter();
    repos = createRepositories(kv);
  });

  /** 白天 07:00–24:00 / 2h，夜间 / 6h，Asia/Shanghai */
  async function useDayNightSchedule() {
    await repos.settings.set('sub_update_enabled', '1');
    await repos.settings.set('sub_update_day_interval', '2');
    await repos.settings.set('sub_update_night_interval', '6');
    await repos.settings.set('sub_update_day_start', '7');
    await repos.settings.set('sub_update_day_end', '24');
    await repos.settings.set('sub_update_timezone', 'Asia/Shanghai');
  }

  it('白天按白天间隔：1h 不更新、2h 更新', async () => {
    await useDayNightSchedule();
    await repos.subscriptions.create({ name: 'day', url: 'https://example.com/day' });
    await repos.settings.set('sub_update_last_at', String(NOW - H));

    const called: string[] = [];
    const fetcher = async (url: string) => {
      called.push(url);
      return '';
    };

    await runScheduled('0 * * * *', NOW, kv, env, fetcher);
    expect(called).toEqual([]);
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NOW - H));

    await repos.settings.set('sub_update_last_at', String(NOW - 2 * H));
    await runScheduled('0 * * * *', NOW, kv, env, fetcher);
    expect(called).toEqual(['https://example.com/day']);
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NOW));
  });

  it('夜间按夜间间隔：2h 不更新、6h 更新', async () => {
    await useDayNightSchedule();
    await repos.subscriptions.create({ name: 'night', url: 'https://example.com/night' });
    await repos.settings.set('sub_update_last_at', String(NIGHT_NOW - 2 * H));

    const called: string[] = [];
    const fetcher = async (url: string) => {
      called.push(url);
      return '';
    };

    await runScheduled('0 * * * *', NIGHT_NOW, kv, env, fetcher);
    expect(called).toEqual([]);
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NIGHT_NOW - 2 * H));

    await repos.settings.set('sub_update_last_at', String(NIGHT_NOW - 6 * H));
    await runScheduled('0 * * * *', NIGHT_NOW, kv, env, fetcher);
    expect(called).toEqual(['https://example.com/night']);
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NIGHT_NOW));
  });

  it('间隔设为 0 → 不更新，也不写时间戳', async () => {
    await repos.settings.set('sub_update_interval', '0');
    await runScheduled('0 * * * *', NOW, kv, env);
    expect(await repos.settings.get('sub_update_last_at')).toBeNull();
  });

  it('未到间隔 → 不更新', async () => {
    await repos.settings.set('sub_update_interval', '6');
    await repos.settings.set('sub_update_last_at', String(NOW - H));
    await runScheduled('0 * * * *', NOW, kv, env);
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NOW - H));
  });

  it('到点 → 执行并记录本次时刻', async () => {
    await repos.settings.set('sub_update_interval', '6');
    await repos.settings.set('sub_update_last_at', String(NOW - 7 * H));
    await runScheduled('0 * * * *', NOW, kv, env);
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NOW));
  });

  it('v2.53.2：首次失败按 1 小时退避安排重试（与整点调度一致）', async () => {
    await repos.settings.set('sub_update_interval', '24');
    const failed = await repos.subscriptions.create({ name: 'fail', url: 'https://example.com/x' });

    await runScheduled('0 * * * *', NOW, kv, env, async () => {
      throw new Error('network down');
    });

    const sub = await repos.subscriptions.getById(failed.id);
    expect(sub?.retryCount).toBe(1);
    // 自动更新由整点触发，退避从 tick 时刻算起，正好落在下一个整点
    expect(sub?.nextRetryAt).toBe(NOW + H);
  });

  it('v2.53.2：整点抖动 60 秒内的重试仍按点执行', async () => {
    await repos.settings.set('sub_update_interval', '24');
    await repos.settings.set('sub_update_last_at', String(NOW));
    const sub = await repos.subscriptions.create({ name: 'retry', url: 'https://example.com/retry' });
    await repos.subscriptions.update(sub.id, {
      status: 'error', errorMessage: 'down', retryCount: 1,
      nextRetryAt: NOW + H + 30_000, lastErrorAt: NOW,
    });

    const called: string[] = [];
    await runScheduled('0 * * * *', NOW + H, kv, env, async (url) => {
      called.push(url);
      return '';
    });

    expect(called).toEqual([sub.url]);
  });

  it('常规更新失败后，到重试时间只重试失败订阅且不推进常规更新时间', async () => {
    await repos.settings.set('sub_update_interval', '24');
    await repos.settings.set('sub_update_last_at', String(NOW - H));
    const failed = await repos.subscriptions.create({ name: 'failed', url: 'https://example.com/failed' });
    await repos.subscriptions.update(failed.id, {
      status: 'error', errorMessage: 'network down', retryCount: 1,
      nextRetryAt: NOW - 1, lastErrorAt: NOW - H,
    });
    const healthy = await repos.subscriptions.create({ name: 'healthy', url: 'https://example.com/healthy' });
    const called: string[] = [];

    await runScheduled('0 * * * *', NOW, kv, env, async (url) => {
      called.push(url);
      throw new Error('still offline');
    });

    expect(called).toEqual([failed.url]);
    expect((await repos.subscriptions.getById(failed.id))?.retryCount).toBe(2);
    expect((await repos.subscriptions.getById(failed.id))?.nextRetryAt).toBeGreaterThan(NOW);
    expect((await repos.subscriptions.getById(healthy.id))?.status).toBe('active');
    expect(await repos.settings.get('sub_update_last_at')).toBe(String(NOW - H));
  });

  it('超过三次自动重试后暂停，等待常规更新或手动操作', async () => {
    await repos.settings.set('sub_update_interval', '24');
    await repos.settings.set('sub_update_last_at', String(NOW - H));
    const failed = await repos.subscriptions.create({ name: 'failed', url: 'https://example.com/failed' });
    await repos.subscriptions.update(failed.id, { status: 'error', retryCount: 4, nextRetryAt: undefined });
    const fetcher = async () => { throw new Error('must not run'); };

    await runScheduled('0 * * * *', NOW, kv, env, fetcher);

    expect((await repos.subscriptions.getById(failed.id))?.retryCount).toBe(4);
  });
});
