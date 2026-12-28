/**
 * 推送 VPS 只允许在吞吐测试完成后自动触发；节点测活/立即测速不得自动推送。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8');

describe('自动推送 VPS 的触发边界', () => {
  it('节点测活服务不再调用 autoPushIfConfigured', () => {
    const src = read('src/services/node-probe.service.ts');
    expect(src).not.toContain('autoPushIfConfigured');
  });

  it('吞吐任务完成时仍会调用 autoPushIfConfigured', () => {
    const src = read('src/services/throughput-probe.service.ts');
    expect(src).toContain('autoPushIfConfigured');
  });
});
