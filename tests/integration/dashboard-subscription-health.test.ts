/**
 * v2.54.1：GET /api/dashboard 返回 subscriptionHealth（按订阅的通/不通统计）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createApp } from '@/api/routes';
import { createAuthService, createPasswordHash } from '@/services/auth.service';
import { createSubscriptionService } from '@/services/subscription.service';
import { createConfigService } from '@/services/config.service';
import { createNode, nodeFingerprint, type Node } from '@/models/node';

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

interface SubHealth {
  id: string;
  name: string;
  enabled: boolean;
  status: string;
  total: number;
  alive: number;
  dead: number;
  unprobed: number;
}
interface DashboardResp {
  success: boolean;
  data: { failedSubscriptions: number; subscriptionHealth: SubHealth[] };
}

describe('GET /api/dashboard：subscriptionHealth', () => {
  let app: ReturnType<typeof createApp>;
  let repos: ReturnType<typeof createRepositories>;
  let kv: MemoryKvAdapter;
  let headers: Record<string, string>;

  const putLatest = (fp: string, status: 'alive' | 'dead') =>
    kv.put(`health:latest:${fp}`, JSON.stringify({
      fingerprint: fp, status, timestamp: Date.now(), tcpLatency: status === 'alive' ? 100 : null,
      tlsLatency: null, httpLatency: null, tlsApplicable: false, error: null, score: 50, statusMachine: 'active',
    }));

  beforeEach(async () => {
    kv = new MemoryKvAdapter();
    repos = createRepositories(kv);
    const { hash, salt } = await createPasswordHash('test-pass');
    await kv.put('admin:hash', JSON.stringify({ hash, salt }));
    const auth = createAuthService(repos.sessions, async () => ({ hash, salt }));
    app = createApp({
      repos,
      auth,
      subscriptions: createSubscriptionService(repos, async () => [], kv),
      config: createConfigService(repos, kv),
      adminPassword: 'test-pass',
      fetchRaw: async () => '',
      parseContent: async () => [],
    });
    const login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass' }),
    });
    const token = ((await login.json()) as { data: { token: string } }).data.token;
    headers = { Cookie: `sub_session=${token}` };
  });

  it('每个订阅返回 total/alive/dead/unprobed，并附带 enabled/status', async () => {
    const a = await repos.subscriptions.create({ name: '全挂订阅', url: 'https://a.example/sub' });
    const b = await repos.subscriptions.create({ name: '正常订阅', url: 'https://b.example/sub' });
    const n1 = mkNode('a1', '10.9.0.1');
    const n2 = mkNode('a2', '10.9.0.2');
    const n3 = mkNode('b1', '10.9.0.3');
    const n4 = mkNode('b2', '10.9.0.4');
    await repos.nodes.setBySubscription(a.id, [n1, n2]);
    await repos.nodes.setBySubscription(b.id, [n3, n4]);
    await repos.subscriptions.update(b.id, { status: 'error' } as never);
    await putLatest(nodeFingerprint(n1), 'dead');
    await putLatest(nodeFingerprint(n2), 'dead');
    await putLatest(nodeFingerprint(n3), 'alive');
    // n4 未探测

    const res = await app.request('/api/dashboard', { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DashboardResp;
    expect(body.data.failedSubscriptions).toBe(1);
    const byName = new Map(body.data.subscriptionHealth.map((s) => [s.name, s]));
    expect(byName.get('全挂订阅')).toMatchObject({ id: a.id, enabled: true, total: 2, alive: 0, dead: 2, unprobed: 0 });
    expect(byName.get('正常订阅')).toMatchObject({ id: b.id, status: 'error', total: 2, alive: 1, dead: 0, unprobed: 1 });
  });
});
