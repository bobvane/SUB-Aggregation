/**
 * 项目日志文件（v2.56.0）
 *
 * 目的：NAS 部署后，订阅更新、连通性测速、吞吐筛选等关键事件写入持久化文件，
 * 方便直接从宿主机读取日志定位问题。
 *
 * 位置：默认与 SQLite 同目录（/data/app.log）；可用 LOG_FILE 环境变量覆盖。
 * 轮转：单个文件超过 5MB 时，把当前文件改名为 app.log.1（只保留一份旧日志，
 * 再次轮转覆盖它），新文件从 0 开始；磁盘占用上限约 10MB。
 *
 * 测试/非 Node 运行时：未调用 configureAppLogger 时所有写入为 no-op，不会产生文件。
 * 凭据脱敏：写入前对常见 token/password/uuid/secret/Bearer 模式做替换。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

export type AppLogLevel = 'INFO' | 'WARN' | 'ERROR';

export const APP_LOG_DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

interface LoggerState {
  filePath: string | null;
  backupPath: string | null;
  maxBytes: number;
  size: number;
}

let state: LoggerState = {
  filePath: null,
  backupPath: null,
  maxBytes: APP_LOG_DEFAULT_MAX_BYTES,
  size: 0,
};

export interface ConfigureLoggerOptions {
  filePath: string;
  maxBytes?: number;
}

function redact(input: string): string {
  return input
    .replace(/https?:\/\/[^\s"'`]+/gi, '[URL]')
    .replace(/([?&]?(?:token|key|password|pass|uuid|secret|sub_key)=)([^&\s"'`]+)/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[REDACTED]');
}

function rotateIfNeeded(incomingBytes: number): void {
  if (!state.filePath || !state.backupPath) return;
  if (state.size + incomingBytes <= state.maxBytes) return;
  try {
    if (existsSync(state.backupPath)) unlinkSync(state.backupPath);
    if (existsSync(state.filePath)) renameSync(state.filePath, state.backupPath);
    state.size = 0;
  } catch {
    // 轮转失败时继续尝试追加，避免丢日志/抛错影响业务
    state.size = 0;
  }
}

/** 在 Node 入口调用：配置日志文件与最大体积（默认 5MB） */
export function configureAppLogger(opts: ConfigureLoggerOptions): void {
  const maxBytes = Number.isFinite(opts.maxBytes) && (opts.maxBytes ?? 0) > 0
    ? Math.floor(opts.maxBytes!)
    : APP_LOG_DEFAULT_MAX_BYTES;
  try {
    mkdirSync(dirname(opts.filePath), { recursive: true });
  } catch {
    // 目录创建失败时保留配置，写入时再尝试
  }
  state = {
    filePath: opts.filePath,
    backupPath: `${opts.filePath}.1`,
    maxBytes,
    size: existsSync(opts.filePath) ? (() => {
      try { return statSync(opts.filePath).size; } catch { return 0; }
    })() : 0,
  };
}

export function getAppLogFilePath(): string | null {
  return state.filePath;
}

export function isAppLoggerConfigured(): boolean {
  return state.filePath !== null;
}

/** 关闭文件日志（测试清理用） */
export function resetAppLoggerForTest(): void {
  state = { filePath: null, backupPath: null, maxBytes: APP_LOG_DEFAULT_MAX_BYTES, size: 0 };
}

function writeLine(level: AppLogLevel, scope: string, message: string, fields?: Record<string, unknown>): void {
  if (!state.filePath) return;
  let line = `[${new Date().toISOString()}] [${level}] [${scope}] ${message}`;
  if (fields && Object.keys(fields).length > 0) {
    try {
      line += ` ${JSON.stringify(fields)}`;
    } catch {
      line += ' {"fields":"unserializable"}';
    }
  }
  line = redact(line) + '\n';
  const bytes = Buffer.byteLength(line, 'utf8');
  rotateIfNeeded(bytes);
  try {
    appendFileSync(state.filePath, line, 'utf8');
    state.size += bytes;
  } catch {
    // 日志写入失败不得影响主业务
  }
}

export function logInfo(scope: string, message: string, fields?: Record<string, unknown>): void {
  writeLine('INFO', scope, message, fields);
}

export function logWarn(scope: string, message: string, fields?: Record<string, unknown>): void {
  writeLine('WARN', scope, message, fields);
}

export function logError(scope: string, message: string, fields?: Record<string, unknown>): void {
  writeLine('ERROR', scope, message, fields);
}
