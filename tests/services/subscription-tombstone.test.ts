/**
 * v2.54.0：订阅更新消失的节点写墓碑（removed_at），而不是物理删除。
 *
 * 旧 mergeNodes 从未把 diff.removedNodes 合并回数组，注释里的 tombstone 分支从未生效：
 * 订阅源临时残缺会直接丢掉节点及其健康/锁定关联。现在：
 *   · 消失节点保留为 tombstone（removed_at > 0，status='removed'），配置/列表按 removed_at 过滤；
 *   · 节点重新出现 → 复活（removed_at 清空、status='active'），不再被永久过滤；
 *   · 墓碑超过 7 天从存储数组中剪除。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createSubscriptionService } from '@/services/subscription.service';
import { createConfigService } from '@/services/config.service';
import { createNode, nodeFingerprint, type Node } from '@/models/node';

const link = (host: string) => `ss://aes-256-gcm:***@${host}:8388#${host}`;
const mkNode = (id: string, host: string, extra: Partial<Node> = {}): Node =>
  createNode({
    id,
    name: host,
    protocol: 'ss',
    server: host,
    port: 8388,
    password: 'pw',
    ...extra,
    metadata: { source: 'test', originalName: host, tags: [] },
  } as Partial<Node> & { name: string });

describe('订阅节点墓碑（removed_at）', () => {
  let kv: MemoryKvAdapter;
  let repos: ReturnType<typeof createRepositories>;
  let subs: ReturnType<typeof createSubscriptionService>;
  let config: ReturnType<typeof createConfigService>;
  let subId: string;

  beforeEach(async () => {
    kv = new MemoryKvAdapter();
    repos = createRepositories(kv);
    subs = createSubscriptionService(repos, async () => [], kv);
    config = createConfigService(repos, kv);
    const sub = await subs.create('T', 'https://example.com/sub');
    subId = sub.id;
  });

  it('节点从订阅消失：保留墓碑，nodeCount 不计入，getNodes() 不输出', async () => {
    await subs.update(subId, async () => [link('a.example.com'), link('b.example.com')].join('\n'));
    const r = await subs.update(subId, async () => link('a.example.com'));
    expect(r.nodeCount).toBe(1);
    expect(r.diff.removed).toBe(1);

    const stored = await repos.nodes.getBySubscription(subId);
    expect(stored).toHaveLength(2);
    const tomb = stored.find((n) => n.server === 'b.example.com')!;
    expect(tomb.removed_at).toBeGreaterThan(0);
    expect(tomb.status).toBe('removed');

    const output = await config.getNodes();
    expect(output.map((n) => n.server)).toEqual(['a.example.com']);
  });

  it('节点重新出现 → 复活（removed_at 清空），并回到配置输出', async () => {
    await subs.update(subId, async () => [link('a.example.com'), link('b.example.com')].join('\n'));
    await subs.update(subId, async () => link('a.example.com'));
    const r = await subs.update(subId, async () => [link('a.example.com'), link('b.example.com')].join('\n'));
    expect(r.nodeCount).toBe(2);

    const stored = await repos.nodes.getBySubscription(subId);
    const revived = stored.find((n) => n.server === 'b.example.com')!;
    expect(revived.removed_at ?? null).toBeNull();
    expect(revived.status).toBe('active');
    expect((await config.getNodes()).map((n) => n.server).sort()).toEqual(['a.example.com', 'b.example.com']);
  });

  it('墓碑超过 7 天后从存储数组剪除（避免轮换订阅无限增长）', async () => {
    const stale = mkNode('stale', 'old.example.com', {
      removed_at: Date.now() - 8 * 24 * 60 * 60 * 1000,
      status: 'removed',
    });
    await repos.nodes.setBySubscription(subId, [mkNode('a', 'a.example.com'), stale]);
    await subs.update(subId, async () => link('a.example.com'));

    const stored = await repos.nodes.getBySubscription(subId);
    expect(stored.some((n) => n.server === 'old.example.com')).toBe(false);
    expect(stored.some((n) => n.server === 'a.example.com')).toBe(true);
  });

  it('墓碑指纹与活跃节点指纹不冲突（既有指纹工具一致）', () => {
    const a = mkNode('a', 'a.example.com');
    const tomb = mkNode('a2', 'a.example.com', { removed_at: 123, status: 'removed' });
    expect(nodeFingerprint(a)).toBe(nodeFingerprint(tomb));
  });
});
