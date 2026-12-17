/**
 * v2.54.0：孤儿健康历史清理。
 *
 * 退出有效节点池的指纹（订阅轮换产生的孤儿）历史只保留 24 小时；
 * 有效节点的历史仍按 30 天保留期处理（不误删）。
 */
import { describe, it, expect } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createNode, nodeFingerprint, type Node } from '@/models/node';
import { createConfigService } from '@/services/config.service';

const mkNode = (id: string, server: string): Node =>
  createNode({
    id,
    name: id,
    protocol: 'vless',
    server,
    port: 443,
    uuid: `uuid-${id}`,
    metadata: { source: 'test', originalName: id, tags: [] },
  } as Partial<Node> & { name: string });

const putHist = (kv: MemoryKvAdapter, fp: string, ts: number) =>
  kv.put(`health:hist:${fp}:${ts}`, JSON.stringify({
    fingerprint: fp, timestamp: ts, status: 'alive', tcpLatency: 80, tlsLatency: null,
    httpLatency: null, tlsApplicable: false, error: null, score: 90,
  }));

describe('孤儿历史保留期（v2.54.0）', () => {
  it('已退出节点池的孤儿历史 >24h 被清理，≤24h 保留；有效节点 30 天内的历史保留', async () => {
    const kv = new MemoryKvAdapter();
    const repos = createRepositories(kv);
    const alive = mkNode('n1', 'alive.example.com');
    const gone = mkNode('n9', 'gone.example.com');
    await repos.nodes.setBySubscription('sub1', [alive]);
    const svc = createConfigService(repos, kv);

    const now = Date.now();
    const aliveFp = nodeFingerprint(alive);
    const goneFp = nodeFingerprint(gone);
    const day = 24 * 60 * 60 * 1000;

    await putHist(kv, aliveFp, now - 10 * day); // 有效节点 10 天前：保留
    await putHist(kv, aliveFp, now - 1000);
    await putHist(kv, goneFp, now - 2 * day);   // 孤儿 2 天前：清理
    await putHist(kv, goneFp, now - 60 * 1000); // 孤儿 1 分钟前：24h 宽限内保留

    const r = await svc.cleanupOrphanedHealthSnapshots();
    expect(r.skipped).toBe(false);

    expect(await kv.get(`health:hist:${aliveFp}:${now - 10 * day}`)).not.toBeNull();
    expect(await kv.get(`health:hist:${goneFp}:${now - 2 * day}`)).toBeNull();
    expect(await kv.get(`health:hist:${goneFp}:${now - 60 * 1000}`)).not.toBeNull();
  });
});
