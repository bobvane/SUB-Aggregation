import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureAppLogger,
  resetAppLoggerForTest,
  getAppLogFilePath,
  logInfo,
  logWarn,
  logError,
} from '@/services/app-logger.service';

let dirs: string[] = [];
function mkLogFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-log-test-'));
  dirs.push(dir);
  return join(dir, 'app.log');
}

afterEach(() => {
  resetAppLoggerForTest();
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  dirs = [];
});

describe('app logger file sink', () => {
  it('未配置时写入是 no-op', () => {
    resetAppLoggerForTest();
    expect(getAppLogFilePath()).toBeNull();
    expect(() => logInfo('test', 'hello')).not.toThrow();
  });

  it('写入文件并包含时间/级别/scope/字段，且脱敏 URL 与 token', () => {
    const file = mkLogFile();
    configureAppLogger({ filePath: file, maxBytes: 1024 * 1024 });
    logInfo('subscription', '开始拉取订阅', { id: 's1', name: '测试', url: 'https://example.com/sub?token=secret123' });
    logWarn('probe', '测试告警', { note: 'Bearer abc.def' });
    logError('throughput', '测试错误', { error: 'token=abc123' });
    const raw = readFileSync(file, 'utf8');
    expect(raw).toContain('[INFO] [subscription] 开始拉取订阅');
    expect(raw).toContain('[WARN] [probe] 测试告警');
    expect(raw).toContain('[ERROR] [throughput] 测试错误');
    expect(raw).not.toContain('secret123');
    expect(raw).not.toContain('abc.def');
    expect(raw).not.toContain('token=abc123');
    expect(raw).toContain('[URL]');
  });

  it('超过 maxBytes 自动轮转为 app.log.1（只保留一份备份）', () => {
    const file = mkLogFile();
    configureAppLogger({ filePath: file, maxBytes: 260 });
    for (let i = 0; i < 30; i++) {
      logInfo('rotate', `第 ${i} 条测试日志 ${'x'.repeat(30)}`, { i });
    }
    expect(existsSync(file)).toBe(true);
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(statSync(file).size).toBeLessThanOrEqual(260);
    const current = readFileSync(file, 'utf8');
    expect(current).toContain('rotate');
    // 轮转后当前日志不应包含第一条（已被归档/覆盖）
    expect(current).not.toContain('第 0 条');
  });
});
