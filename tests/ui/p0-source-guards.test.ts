/**
 * P0-A：静态调用点保护，避免后续改动重新引入批量 /nodes/health
 * 或让设置页重新加载规则目录。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');

function slice(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + 1);
  if (start < 0 || end < 0) throw new Error(`missing slice ${startMarker}`);
  return source.slice(start, end);
}

describe('P0-A：调用点静态保护', () => {
  it('loadNodes 不再批量请求 /nodes/health，并使用 healthTimestamp 派生健康', () => {
    const block = slice('function loadNodes(forceRefresh = false)', '/** 把最近一次 /nodes 统计');
    expect(block).not.toContain("api('/nodes/health')");
    expect(block).toContain('healthTimestamp');
    expect(block).toContain('hasHealth');
  });

  it('loadSettings 不再加载规则目录', () => {
    const block = slice('function loadSettings(force = false)', '// ===== 测速核心');
    expect(block).not.toContain('loadCatalogStatus');
    expect(block).not.toContain('searchCatalog');
    expect(block).toContain("api('/settings')");
    expect(block).toContain('loadCoreStatus');
  });

  it('单节点健康历史接口仍然保留', () => {
    expect(source).toContain('/nodes/health?fingerprint=');
  });
});
