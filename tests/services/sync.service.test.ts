import { describe, it, expect } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createNode, nodeFingerprint, type Node } from '@/models/node';
import { KV_KEYS } from '@/models/config';
import {
  SYNC_PEER_URL_KEY,
  SYNC_TOKEN_KEY,
  SYNC_AUTO_PUSH_KEY,
  normalizeSyncEndpoint,
  generateSyncToken,
  verifySyncToken,
  buildSyncPayload,
  mergeSyncPayload,
  pushSyncResults,
  readSyncSettings,
  readSyncHistory,
  SYNC_HISTORY_KEY,
} from '@/services/sync.service';
import { nodeConnectivityHash } from '@/services/node-probe.service';

const mkNode = (id: string, uuid = `uuid-${id}`): Node =>
  createNode({
    id,
    name: id,
    protocol: 'vless',
    server: `${id}.example.com`,
    port: 443,
    uuid,
    metadata: { source: 'test', originalName: id, tags: [] },
  } as Partial<Node> & { name: string });

const healthItem = (n: Node, ts: number, latency = 120) => ({
  nodeId: n.id,
  fingerprint: nodeFingerprint(n),
  timestamp: ts,
  tcpLatency: latency,
  tlsLatency: null,
  httpLatency: null,
  status: 'alive',
  tlsApplicable: false,
  error: null,
  score: 95,
  statusMachine: 'active',
});

const throughputItem = (n: Node, ts: number, ok = true) => ({
  nodeId: n.id,
  fingerprint: nodeFingerprint(n),
  timestamp: ts,
  url: 'https://proof.ovh.net/files/10Mb.dat',
  ok,
  mbps: ok ? 20 : null,
  passed4: ok,
  passed10: ok,
  stage4: { bytes: ok ? 4194304 : 0, expectedBytes: 4194304, ttfbMs: 100, totalMs: 1000, mbps: 30, completed: ok, error: ok ? null : '超时' },
  stage10: ok ? { bytes: 10485760, expectedBytes: 10485760, ttfbMs: 100, totalMs: 4000, mbps: 20, completed: true, error: null } : null,
  error: ok ? null : '超时',
});

async function setupNodes(kv: MemoryKvAdapter, nodes: Node[]) {
  const repos = createRepositories(kv);
  await repos.nodes.setBySubscription('sub1', nodes);
  return repos;
}

describe('sync service', () => {
  it('normalizeSyncEndpoint handles domain/IP/port/URL', () => {
    expect(normalizeSyncEndpoint('vps.example.com')).toBe('https://vps.example.com/api/sync/ingest');
    expect(normalizeSyncEndpoint('https://vps.example.com')).toBe('https://vps.example.com/api/sync/ingest');
    expect(normalizeSyncEndpoint('vps.example.com:8443')).toBe('http://vps.example.com:8443/api/sync/ingest');
    expect(normalizeSyncEndpoint('https://vps.example.com:8443/')).toBe('https://vps.example.com:8443/api/sync/ingest');
    expect(normalizeSyncEndpoint('1.2.3.4')).toBe('http://1.2.3.4:20130/api/sync/ingest');
    expect(normalizeSyncEndpoint('1.2.3.4:8080')).toBe('http://1.2.3.4:8080/api/sync/ingest');
    expect(normalizeSyncEndpoint('https://vps.example.com/api/sync/ingest')).toBe('https://vps.example.com/api/sync/ingest');
  });

  it('token generate/verify', () => {
    const t = generateSyncToken();
    expect(t.length).toBeGreaterThanOrEqual(30);
    expect(verifySyncToken(t, t)).toBe(true);
    expect(verifySyncToken(t, t + 'x')).toBe(false);
    expect(verifySyncToken('', '')).toBe(false);
    expect(verifySyncToken('a', t)).toBe(false);
  });

  it('build payload: includes nodeHash, excludes credentials; merge accepts newer, ignores stale/hash mismatch/unknown', async () => {
    const sender = new MemoryKvAdapter();
    const a = mkNode('a');
    const b = mkNode('b');
    const reposA = await setupNodes(sender, [a, b]);
    const h = healthItem(a, 1000);
    await sender.put(KV_KEYS.healthLatest(nodeFingerprint(a)), JSON.stringify(h));
    await sender.put(KV_KEYS.throughputLatest(nodeFingerprint(a)), JSON.stringify(throughputItem(a, 1000)));

    const payload = await buildSyncPayload(sender, reposA);
    expect(payload.health).toHaveLength(1);
    expect(payload.throughput).toHaveLength(1);
    expect(payload.health[0].nodeHash).toBe(nodeConnectivityHash(a));
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain('uuid-a');
    expect(raw).not.toContain('password');

    // receiver with same nodes
    const receiver = new MemoryKvAdapter();
    const reposB = await setupNodes(receiver, [a, b]);
    // local newer result on b? add a stale item for a? use payload with ts 1000, local a ts 2000 -> stale
    await receiver.put(KV_KEYS.healthLatest(nodeFingerprint(a)), JSON.stringify(healthItem(a, 2000, 99)));
    const r1 = await mergeSyncPayload(receiver, payload, { repos: reposB });
    expect(r1.healthStale).toBe(1);
    expect(r1.throughputAccepted).toBe(1);
    expect(r1.healthAccepted).toBe(0);

    // fresh receiver accepts health
    const receiver2 = new MemoryKvAdapter();
    const repos2 = await setupNodes(receiver2, [a, b]);
    const r2 = await mergeSyncPayload(receiver2, payload, { repos: repos2 });
    expect(r2.healthAccepted).toBe(1);
    expect(r2.throughputAccepted).toBe(1);
    expect(r2.nodesAccepted).toBe(1);
    expect(r2.receivedAt).toBeGreaterThan(0);
    const recvHist = await readSyncHistory(receiver2);
    expect(recvHist.length).toBe(1);
    expect(recvHist[0].type).toBe('receive');
    expect(recvHist[0].ok).toBe(true);
    expect(recvHist[0].nodes).toBe(1);
    expect(recvHist[0].healthAccepted).toBe(1);
    expect(recvHist[0].throughputAccepted).toBe(1);

    // hash mismatch (node changed credentials)
    const changedA = mkNode('a', 'uuid-a-new');
    const receiver3 = new MemoryKvAdapter();
    const repos3 = await setupNodes(receiver3, [changedA]);
    const r3 = await mergeSyncPayload(receiver3, payload, { repos: repos3 });
    expect(r3.healthHashMismatch).toBe(1);
    expect(r3.throughputHashMismatch).toBe(1);
    expect(r3.healthAccepted).toBe(0);

    // unknown node
    const receiver4 = new MemoryKvAdapter();
    const repos4 = await setupNodes(receiver4, [mkNode('other')]);
    const r4 = await mergeSyncPayload(receiver4, payload, { repos: repos4 });
    expect(r4.healthUnknown).toBe(1);
    expect(r4.throughputUnknown).toBe(1);
  });

  it('push pushSyncResults sends X-Sync-Token and stores last_push', async () => {
    const kv = new MemoryKvAdapter();
    const n = mkNode('push');
    const repos = await setupNodes(kv, [n]);
    await kv.put(KV_KEYS.healthLatest(nodeFingerprint(n)), JSON.stringify(healthItem(n, 1000)));
    await kv.put(KV_KEYS.setting(SYNC_PEER_URL_KEY), 'vps.example.com');
    await kv.put(KV_KEYS.setting(SYNC_TOKEN_KEY), 'secret-token');
    await kv.put(KV_KEYS.setting(SYNC_AUTO_PUSH_KEY), '1');
    expect((await readSyncSettings(kv)).peerUrl).toBe('vps.example.com');

    let seenUrl = '';
    let seenToken = '';
    let seenBody = '';
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenToken = String((init?.headers as Record<string, string>)['X-Sync-Token'] || '');
      seenBody = String(init?.body || '');
      return new Response(JSON.stringify({ success: true, data: { healthAccepted: 1, throughputAccepted: 0 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    const res = await pushSyncResults(kv, { repos, fetcher: fakeFetch });
    expect(res.ok).toBe(true);
    expect(seenUrl).toBe('https://vps.example.com/api/sync/ingest');
    expect(seenToken).toBe('secret-token');
    expect(seenBody).toContain('fingerprint');
    expect(res.sentHealth).toBe(1);
    expect(res.sentNodes).toBe(1);
    const last = JSON.parse((await kv.get('sync:last_push'))!);
    expect(last.ok).toBe(true);
    expect(last.sentHealth).toBe(1);
    expect(last.endpoint).toBe('https://vps.example.com/api/sync/ingest');
    const pushHist = await readSyncHistory(kv);
    expect(pushHist.length).toBe(1);
    expect(pushHist[0].type).toBe('push');
    expect(pushHist[0].ok).toBe(true);
    expect(pushHist[0].peerUrl).toBe('vps.example.com');
    expect(pushHist[0].endpoint).toBe('https://vps.example.com/api/sync/ingest');
    expect(pushHist[0].nodes).toBe(1);
    expect(pushHist[0].sentHealth).toBe(1);
    expect(pushHist[0].durationMs).toBeGreaterThanOrEqual(0);
    const rawHist = JSON.parse((await kv.get(SYNC_HISTORY_KEY))!);
    expect(Array.isArray(rawHist)).toBe(true);
  });
});
