/**
 * P0-A：页面加载 Promise/TTL 缓存单元测试。
 * 从 public/index.html 抽取页面加载缓存块，在 vm 中执行。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';

function loadPageCache() {
  const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');
  const start = source.indexOf('// ============ Page load cache (P0-A) ============');
  const end = source.indexOf('// ============ 命令面板', start);
  if (start < 0 || end < 0) throw new Error('page load cache block not found');
  let now = 1_000_000;
  const sandbox: Record<string, unknown> = {
    Date: { now: () => now },
    Promise,
    Object,
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  return {
    sandbox,
    setNow: (v: number) => { now = v; },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('P0-A：页面加载缓存', () => {
  it('请求中复用 Promise；成功后在 TTL 内复用；过期后重新请求', async () => {
    const { sandbox, setNow } = loadPageCache();
    const withPageLoad = sandbox.withPageLoad as (name: string, force: boolean, task: () => Promise<unknown>) => Promise<unknown>;
    let calls = 0;
    const task = async () => { calls++; await tick(); return true; };

    const p1 = withPageLoad('dashboard', false, task);
    const p2 = withPageLoad('dashboard', false, task);
    expect(p1).toBe(p2);
    await p1;
    expect(calls).toBe(1);

    setNow(1_000_000 + 1_000);
    await withPageLoad('dashboard', false, task);
    expect(calls).toBe(1);

    setNow(1_000_000 + 30_000);
    await withPageLoad('dashboard', false, task);
    expect(calls).toBe(2);

    await withPageLoad('dashboard', true, task);
    expect(calls).toBe(3);
  });

  it('任务返回 false 视为失败：不写 loadedAt，下一次允许重试', async () => {
    const { sandbox } = loadPageCache();
    const withPageLoad = sandbox.withPageLoad as (name: string, force: boolean, task: () => Promise<unknown>) => Promise<unknown>;
    let calls = 0;
    const fail = async () => { calls++; return false; };
    await withPageLoad('subscribe', false, fail);
    await withPageLoad('subscribe', false, fail);
    expect(calls).toBe(2);
  });

  it('任务抛错后释放 Promise，允许重试', async () => {
    const { sandbox } = loadPageCache();
    const withPageLoad = sandbox.withPageLoad as (name: string, force: boolean, task: () => Promise<unknown>) => Promise<unknown>;
    let calls = 0;
    const task = async () => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return true;
    };
    await expect(withPageLoad('nodes', false, task)).rejects.toThrow('boom');
    await withPageLoad('nodes', false, task);
    expect(calls).toBe(2);
  });

  it('invalidatePageLoad 立即失效缓存', async () => {
    const { sandbox } = loadPageCache();
    const withPageLoad = sandbox.withPageLoad as (name: string, force: boolean, task: () => Promise<unknown>) => Promise<unknown>;
    const invalidate = sandbox.invalidatePageLoad as (name: string) => void;
    let calls = 0;
    const task = async () => { calls++; return true; };
    await withPageLoad('settings', false, task);
    await withPageLoad('settings', false, task);
    expect(calls).toBe(1);
    invalidate('settings');
    await withPageLoad('settings', false, task);
    expect(calls).toBe(2);
  });
});
