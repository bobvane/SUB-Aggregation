/**
 * v2.54.1：订阅级节点健康汇总（仪表盘「需要关注 → 订阅节点可用情况」）。
 */
import { describe, it, expect } from 'vitest';
import { summarizeSubscriptionHealth } from '@/services/subscription-health';
import { createNode, nodeFingerprint, type Node } from '@/models/node';

const mk = (id: string, server: string, extra: Partial<Node> = {}): Node =>
  createNode({
    id,
    name: id,
    protocol: 'vless',
    server,
    port: 443,
    uuid: `uuid-${id}`,
    metadata: { source: 'test', originalName: id, tags: [] },
    ...extra,
  } as Partial<Node> & { name: string });

const health = (entries: Array<[Node, 'alive' | 'dead' | 'error']>) =>
  new Map(entries.map(([n, status]) => [nodeFingerprint(n), { status }]));

describe('summarizeSubscriptionHealth', () => {
  it('统计 total / alive / dead / unprobed，排除 removed_at，按指纹去重', () => {
    const a = mk('a', '10.0.0.1');
    const b = mk('b', '10.0.0.2');
    const c = mk('c', '10.0.0.3');
    const removed = mk('r', '10.0.0.4', { removed_at: Date.now(), status: 'removed' });
    const dupA = mk('a2', '10.0.0.1'); // 同指纹重复
    const s = summarizeSubscriptionHealth([a, b, c, removed, dupA], health([[a, 'alive'], [b, 'dead']]));
    expect(s).toEqual({ total: 3, alive: 1, dead: 1, unprobed: 1 });
  });

  it('空订阅返回全 0', () => {
    expect(summarizeSubscriptionHealth([], new Map())).toEqual({ total: 0, alive: 0, dead: 0, unprobed: 0 });
  });

  it('status !== alive 的已有快照都算不通（timeout / error）', () => {
    const a = mk('a', '10.0.0.5');
    const b = mk('b', '10.0.0.6');
    const s = summarizeSubscriptionHealth([a, b], health([[a, 'error'], [b, 'alive']]));
    expect(s.dead).toBe(1);
    expect(s.alive).toBe(1);
    expect(s.unprobed).toBe(0);
  });
});
