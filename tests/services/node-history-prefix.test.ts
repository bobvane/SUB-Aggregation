/**
 * v2.54.0：健康历史按指纹精确读取，避免 ...:vless 误读 ...:vless:xhttp 的历史。
 *
 * 指纹规则：VLESS TCP = server:port:vless；VLESS XHTTP = server:port:vless:xhttp。
 * 两者的历史键前缀同为 `health:hist:server:port:vless:`，旧实现 list(prefix) 会把
 * XHTTP 节点的历史混进 TCP 节点的评分与状态机（反之亦然）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { MemoryKvAdapter } from '@/storage/kv';
import { getNodeHealthHistory } from '@/services/node-probe.service';
import { createNode, nodeFingerprint, type Node } from '@/models/node';

const mk = (name: string, transport?: Node['transport']): Node =>
  createNode({
    id: name,
    name,
    protocol: 'vless',
    server: 'edge.example.com',
    port: 443,
    uuid: `uuid-${name}`,
    transport,
    metadata: { source: 'test', originalName: name, tags: [] },
  } as Partial<Node> & { name: string });

const putHist = (kv: MemoryKvAdapter, fp: string, ts: number, status: 'alive' | 'dead') =>
  kv.put(`health:hist:${fp}:${ts}`, JSON.stringify({
    fingerprint: fp, timestamp: ts, status,
    tcpLatency: status === 'alive' ? 80 : null, tlsLatency: null, httpLatency: null,
    tlsApplicable: false, error: null, score: status === 'alive' ? 90 : 0,
  }));

afterEach(() => { /* no shared state */ });

describe('健康历史前缀隔离（vless vs vless:xhttp）', () => {
  it('TCP 节点与 XHTTP 节点指纹互为前缀，历史读取互不串扰', async () => {
    const kv = new MemoryKvAdapter();
    const tcp = mk('TCP', undefined);
    const xhttp = mk('XHTTP', { type: 'xhttp' } as unknown as Node['transport']);
    const tcpFp = nodeFingerprint(tcp);
    const xhttpFp = nodeFingerprint(xhttp);
    expect(tcpFp).toBe('edge.example.com:443:vless');
    expect(xhttpFp).toBe('edge.example.com:443:vless:xhttp');

    const now = Date.now();
    await putHist(kv, tcpFp, now - 1000, 'alive');
    await putHist(kv, xhttpFp, now - 2000, 'dead');
    await putHist(kv, xhttpFp, now - 500, 'dead');

    const tcpHistory = await getNodeHealthHistory(tcpFp, kv);
    expect(tcpHistory).toHaveLength(1);
    expect(tcpHistory[0].status).toBe('alive');
    expect(tcpHistory[0].fingerprint).toBe(tcpFp);

    const xhttpHistory = await getNodeHealthHistory(xhttpFp, kv);
    expect(xhttpHistory.map((h) => h.status)).toEqual(['dead', 'dead']);
    expect(xhttpHistory.every((h) => h.fingerprint === xhttpFp)).toBe(true);
  });
});
