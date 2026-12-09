import { describe, it, expect } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import {
  DEFAULT_SUB_UPDATE_SCHEDULE,
  SUB_UPDATE_SCHEDULE_KEYS,
  isDayHour,
  isValidTimeZone,
  loadSubUpdateSchedule,
  localHour,
  resolveActiveIntervalHours,
  resolveSubUpdatePeriod,
} from '@/services/sub-update-schedule';

function settings(kv: MemoryKvAdapter) {
  return createRepositories(kv).settings;
}

describe('订阅自动更新：白天/夜间双间隔', () => {
  it('全新部署使用默认值：启用、白天 2h、夜间 6h、07:00–24:00、Asia/Shanghai', async () => {
    const kv = new MemoryKvAdapter();
    expect(await loadSubUpdateSchedule(settings(kv))).toEqual(DEFAULT_SUB_UPDATE_SCHEDULE);
  });

  it('旧版 0 = 关闭；1-12 沿用；13-24 夹到 12', async () => {
    const kv = new MemoryKvAdapter();
    const s = settings(kv);

    await s.set(SUB_UPDATE_SCHEDULE_KEYS.legacyInterval, '0');
    expect((await loadSubUpdateSchedule(s)).enabled).toBe(false);

    await s.set(SUB_UPDATE_SCHEDULE_KEYS.legacyInterval, '6');
    const six = await loadSubUpdateSchedule(s);
    expect(six.enabled).toBe(true);
    expect(six.dayIntervalHours).toBe(6);
    expect(six.nightIntervalHours).toBe(6);

    await s.set(SUB_UPDATE_SCHEDULE_KEYS.legacyInterval, '24');
    const day = await loadSubUpdateSchedule(s);
    expect(day.enabled).toBe(true);
    expect(day.dayIntervalHours).toBe(12);
    expect(day.nightIntervalHours).toBe(12);
  });

  it('新字段优先于旧字段，非法时区回退默认', async () => {
    const kv = new MemoryKvAdapter();
    const s = settings(kv);
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.legacyInterval, '24');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.enabled, '0');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayInterval, '1');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.nightInterval, '8');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayStart, '9');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayEnd, '22');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.timeZone, 'Not/AZone');

    const schedule = await loadSubUpdateSchedule(s);
    expect(schedule.enabled).toBe(false);
    expect(schedule.dayIntervalHours).toBe(1);
    expect(schedule.nightIntervalHours).toBe(8);
    // ???????????? sub_update_day_start / sub_update_day_end
    expect(schedule.dayStartHour).toBe(7);
    expect(schedule.dayEndHour).toBe(24);
    expect(schedule.timeZone).toBe(DEFAULT_SUB_UPDATE_SCHEDULE.timeZone);
  });

  it('时区换算：Asia/Shanghai 的 07:00 是白天，00:00 是夜间', () => {
    expect(localHour(Date.UTC(2026, 0, 1, 23, 0, 0), 'Asia/Shanghai')).toBe(7);
    expect(localHour(Date.UTC(2026, 0, 1, 16, 0, 0), 'Asia/Shanghai')).toBe(0);
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('Not/AZone')).toBe(false);
  });

  it('07:00–24:00 时段边界：06 夜、07 白、23 白、00 夜', () => {
    expect(isDayHour(6, 7, 24)).toBe(false);
    expect(isDayHour(7, 7, 24)).toBe(true);
    expect(isDayHour(23, 7, 24)).toBe(true);
    expect(isDayHour(0, 7, 24)).toBe(false);
  });

  it('按当前时段取间隔：白天 2h、夜间 6h', async () => {
    const kv = new MemoryKvAdapter();
    const s = settings(kv);
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.enabled, '1');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayInterval, '2');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.nightInterval, '6');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayStart, '7');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayEnd, '24');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.timeZone, 'Asia/Shanghai');
    const schedule = await loadSubUpdateSchedule(s);

    const day = Date.UTC(2026, 0, 1, 23, 0, 0); // 07:00 +08
    const night = Date.UTC(2026, 0, 1, 16, 0, 0); // 00:00 +08
    expect(resolveSubUpdatePeriod(schedule, day)).toBe('day');
    expect(resolveActiveIntervalHours(schedule, day)).toBe(2);
    expect(resolveSubUpdatePeriod(schedule, night)).toBe('night');
    expect(resolveActiveIntervalHours(schedule, night)).toBe(6);
  });

  it('关闭时生效间隔为 0；跨午夜时段也能正确判断', async () => {
    const kv = new MemoryKvAdapter();
    const s = settings(kv);
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.enabled, '0');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayStart, '22');
    await s.set(SUB_UPDATE_SCHEDULE_KEYS.dayEnd, '6');
    const schedule = await loadSubUpdateSchedule(s);

    expect(resolveActiveIntervalHours(schedule, Date.UTC(2026, 0, 1, 0, 0, 0))).toBe(0);
    expect(isDayHour(23, 22, 6)).toBe(true);
    expect(isDayHour(5, 22, 6)).toBe(true);
    expect(isDayHour(12, 22, 6)).toBe(false);
  });
});
