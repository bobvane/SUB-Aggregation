/**
 * P0-A：hashchange 同页短路，避免 switchPage 双执行。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';

function loadHashHandler() {
  const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');
  const start = source.indexOf("window.addEventListener('hashchange'");
  const end = source.indexOf('});', start);
  if (start < 0 || end < 0) throw new Error('hashchange handler not found');
  let handler: (() => void) | null = null;
  const calls: string[] = [];
  const sandbox: Record<string, unknown> = {
    window: {
      location: { hash: '' },
      addEventListener: (_ev: string, fn: () => void) => { handler = fn; },
    },
    state: { currentPage: 'dashboard' },
    switchPage: (page: string) => { calls.push(page); },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end + 3), sandbox);
  return {
    sandbox,
    calls,
    fire: (hash: string) => {
      (sandbox.window as { location: { hash: string } }).location.hash = hash;
      if (!handler) throw new Error('handler not registered');
      handler();
    },
  };
}

describe('P0-A：hashchange 导航去重', () => {
  it('同页 hashchange 不重复调用 switchPage', () => {
    const h = loadHashHandler();
    h.sandbox.state = { currentPage: 'nodes' };
    h.fire('#nodes');
    expect(h.calls).toEqual([]);
  });

  it('不同页 hashchange 正常调用一次 switchPage', () => {
    const h = loadHashHandler();
    h.sandbox.state = { currentPage: 'dashboard' };
    h.fire('#nodes');
    expect(h.calls).toEqual(['nodes']);
  });

  it('非法 hash 不调用 switchPage', () => {
    const h = loadHashHandler();
    h.sandbox.state = { currentPage: 'dashboard' };
    h.fire('#unknown');
    expect(h.calls).toEqual([]);
  });
});
