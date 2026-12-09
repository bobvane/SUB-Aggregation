/**
 * 订阅自动更新：白天/夜间双间隔配置与时段判断。
 *
 * 设计要点：
 * - 调度器仍按整点检查（`0 * * * *`），本模块只负责“当前时段用哪个间隔”。
 * - 时段边界和时区必须显式配置/兜底：容器默认 UTC，直接用 UTC 判断白天会错 8 小时。
 * - 旧版 `sub_update_interval` 作为迁移来源：0=关闭，1-12 沿用，13-24 夹到 12。
 */

export interface SettingsReader {
  get(key: string): Promise<string | null>;
}

export interface SubUpdateSchedule {
  enabled: boolean;
  /** 白天间隔，1-12 小时 */
  dayIntervalHours: number;
  /** 夜间间隔，1-12 小时 */
  nightIntervalHours: number;
  /** 白天开始整点，0-23 */
  dayStartHour: number;
  /** 白天结束整点，1-24；24 表示当天结束的 24:00 */
  dayEndHour: number;
  /** IANA 时区，如 Asia/Shanghai */
  timeZone: string;
}

export const SUB_UPDATE_SCHEDULE_KEYS = {
  enabled: 'sub_update_enabled',
  dayInterval: 'sub_update_day_interval',
  nightInterval: 'sub_update_night_interval',
  /** 旧版可配置的白天开始/结束，已固定在下方常量；保留键名仅供升级时清理理解 */
  dayStart: 'sub_update_day_start',
  dayEnd: 'sub_update_day_end',
  timeZone: 'sub_update_timezone',
  legacyInterval: 'sub_update_interval',
} as const;

/** 白天时段固定为 07:00–24:00（用户 2026-12-09：白天时间固定） */
export const FIXED_DAY_START_HOUR = 7;
export const FIXED_DAY_END_HOUR = 24;

export const DEFAULT_SUB_UPDATE_SCHEDULE: SubUpdateSchedule = {
  enabled: true,
  dayIntervalHours: 2,
  nightIntervalHours: 6,
  dayStartHour: FIXED_DAY_START_HOUR,
  dayEndHour: FIXED_DAY_END_HOUR,
  timeZone: 'Asia/Shanghai',
};

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseIntOr(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * 读取配置。新字段缺失时用旧版单间隔迁移：
 * - 旧值 0 → 关闭
 * - 旧值 1-12 → 白天/夜间都沿用
 * - 旧值 13-24 → 白天/夜间都夹到 12
 */
export async function loadSubUpdateSchedule(settings: SettingsReader): Promise<SubUpdateSchedule> {
  const [enabledRaw, dayRaw, nightRaw, tzRaw, legacyRaw] = await Promise.all([
    settings.get(SUB_UPDATE_SCHEDULE_KEYS.enabled),
    settings.get(SUB_UPDATE_SCHEDULE_KEYS.dayInterval),
    settings.get(SUB_UPDATE_SCHEDULE_KEYS.nightInterval),
    settings.get(SUB_UPDATE_SCHEDULE_KEYS.timeZone),
    settings.get(SUB_UPDATE_SCHEDULE_KEYS.legacyInterval),
  ]);

  const legacy = parseIntOr(legacyRaw, NaN);
  const legacyValid = Number.isInteger(legacy) && legacy >= 0 && legacy <= 24;
  const legacyInterval = legacyValid && legacy >= 1 ? clampInt(legacy, 1, 12) : null;

  const enabled = enabledRaw !== null
    ? enabledRaw === '1' || enabledRaw.toLowerCase() === 'true'
    : legacyValid
      ? legacy !== 0
      : DEFAULT_SUB_UPDATE_SCHEDULE.enabled;

  const dayIntervalHours = dayRaw !== null
    ? clampInt(parseIntOr(dayRaw, DEFAULT_SUB_UPDATE_SCHEDULE.dayIntervalHours), 1, 12)
    : legacyInterval ?? DEFAULT_SUB_UPDATE_SCHEDULE.dayIntervalHours;
  const nightIntervalHours = nightRaw !== null
    ? clampInt(parseIntOr(nightRaw, DEFAULT_SUB_UPDATE_SCHEDULE.nightIntervalHours), 1, 12)
    : legacyInterval ?? DEFAULT_SUB_UPDATE_SCHEDULE.nightIntervalHours;

  // 白天时段固定 07:00–24:00，不再读取可配置的起止时间。
  const dayStartHour = FIXED_DAY_START_HOUR;
  const dayEndHour = FIXED_DAY_END_HOUR;

  const tzCandidate = tzRaw?.trim() ?? '';
  const timeZone = tzCandidate && isValidTimeZone(tzCandidate)
    ? tzCandidate
    : DEFAULT_SUB_UPDATE_SCHEDULE.timeZone;

  return { enabled, dayIntervalHours, nightIntervalHours, dayStartHour, dayEndHour, timeZone };
}

/** 当前时刻在指定 IANA 时区的小时（0-23） */
export function localHour(nowMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(nowMs));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  return Number.isFinite(hour) ? hour % 24 : 0;
}

/**
 * 某个小时是否属于白天时段。
 * - start < end：同一天内，如 7 → 24。
 * - start > end：跨午夜，如 22 → 6。
 * - start === end：退化配置，视作全天。
 */
export function isDayHour(hour: number, dayStartHour: number, dayEndHour: number): boolean {
  if (dayStartHour === dayEndHour) return true;
  if (dayStartHour < dayEndHour) return hour >= dayStartHour && hour < dayEndHour;
  return hour >= dayStartHour || hour < dayEndHour;
}

export type SubUpdatePeriod = 'day' | 'night';

export function resolveSubUpdatePeriod(schedule: SubUpdateSchedule, nowMs: number): SubUpdatePeriod {
  return isDayHour(localHour(nowMs, schedule.timeZone), schedule.dayStartHour, schedule.dayEndHour)
    ? 'day'
    : 'night';
}

/** 当前时段生效的调度间隔；关闭时返回 0 */
export function resolveActiveIntervalHours(schedule: SubUpdateSchedule, nowMs: number): number {
  if (!schedule.enabled) return 0;
  return resolveSubUpdatePeriod(schedule, nowMs) === 'day'
    ? schedule.dayIntervalHours
    : schedule.nightIntervalHours;
}
