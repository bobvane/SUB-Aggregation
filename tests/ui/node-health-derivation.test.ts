/**
 * P0-A：健康派生语义。未探测节点不能因为 state.nodeHealth 有对象而显示“超时”。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'public/index.html'), 'utf8');

function extractFunction(name: string): string {
  const start = source.indexOf(`function ${name}`);
  if (start < 0) throw new Error(`function ${name} not found`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} braces not closed`);
}

function loadFns() {
  const sandbox: Record<string, unknown> = { state: { nodeHealth: {} } };
  vm.createContext(sandbox);
  vm.runInContext(extractFunction('nodeLatency') + '\n' + extractFunction('latencyCell'), sandbox);
  return sandbox;
}

const node = (over: Record<string, unknown> = {}) => ({
  fingerprint: 'fp-1',
  name: 'test',
  latency: null,
  healthStatus: null,
  ...over,
});

describe('P0-A：节点健康显示语义', () => {
  it('从未探测：nodeLatency 为 null，latencyCell 显示未探测', () => {
    const s = loadFns();
    const n = node();
    expect((s.nodeLatency as (n: unknown) => unknown)(n)).toBeNull();
    const html = (s.latencyCell as (n: unknown) => string)(n);
    expect(html).toContain('未探测');
    expect(html).not.toContain('超时');
  });

  it('dead/无延迟：显示超时', () => {
    const s = loadFns();
    (s.state as { nodeHealth: Record<string, unknown> }).nodeHealth = {
      'fp-1': { status: 'dead', latency: null, timestamp: 1 },
    };
    const n = node({ healthStatus: 'dead' });
    expect((s.nodeLatency as (n: unknown) => unknown)(n)).toBeNull();
    expect((s.latencyCell as (n: unknown) => string)(n)).toContain('超时');
  });

  it('alive 且有延迟：显示数值', () => {
    const s = loadFns();
    (s.state as { nodeHealth: Record<string, unknown> }).nodeHealth = {
      'fp-1': { status: 'alive', latency: 88, timestamp: 1 },
    };
    const n = node({ healthStatus: 'alive', latency: 88 });
    expect((s.nodeLatency as (n: unknown) => unknown)(n)).toBe(88);
    expect((s.latencyCell as (n: unknown) => string)(n)).toContain('88');
  });
});
