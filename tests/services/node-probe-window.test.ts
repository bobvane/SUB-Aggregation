import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryKvAdapter } from '@/storage/kv';
import { KV_KEYS } from '@/models/config';
import { resolveWindowHours } from '@/services/node-probe.service';

/**
 * 统计窗口 = 当前时段对应的订阅更新间隔（白天/夜间双间隔）。
 * 旧版 sub_update_interval 仍兼容：0=关闭→24，1-12 沿用，13-24 夹到 12。
 */
describe('resolveWindowHours (五维评分统计窗口)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('读取旧版 sub_update_interval（1-12）', async () => {
    const kv = new MemoryKvAdapter();
    await kv.put(KV_KEYS.setting('sub_update_interval'), '6');
    expect(await resolveWindowHours(kv)).toBe(6);
  });

  it('0（关闭自动更新）回退 24', async () => {
    const kv = new MemoryKvAdapter();
    await kv.put(KV_KEYS.setting('sub_update_interval'), '0');
    expect(await resolveWindowHours(kv)).toBe(24);
  });

  it('未设置/非法值 → 使用新默认值（白天 2 / 夜间 6）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T04:00:00Z')); // 12:00 +08，白天
    expect(await resolveWindowHours(new MemoryKvAdapter())).toBe(2);

    const kv = new MemoryKvAdapter();
    await kv.put(KV_KEYS.setting('sub_update_interval'), 'abc');
    expect(await resolveWindowHours(kv)).toBe(2);
  });

  it('白天/夜间分别取各自窗口', async () => {
    const kv = new MemoryKvAdapter();
    await kv.put(KV_KEYS.setting('sub_update_enabled'), '1');
    await kv.put(KV_KEYS.setting('sub_update_day_interval'), '2');
    await kv.put(KV_KEYS.setting('sub_update_night_interval'), '6');
    await kv.put(KV_KEYS.setting('sub_update_day_start'), '7');
    await kv.put(KV_KEYS.setting('sub_update_day_end'), '24');
    await kv.put(KV_KEYS.setting('sub_update_timezone'), 'Asia/Shanghai');

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T04:00:00Z')); // 12:00 +08，白天
    expect(await resolveWindowHours(kv)).toBe(2);

    vi.setSystemTime(new Date('2026-01-01T18:00:00Z')); // 02:00 +08，夜间
    expect(await resolveWindowHours(kv)).toBe(6);
  });
});
