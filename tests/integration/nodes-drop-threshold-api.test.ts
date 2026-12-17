/**
 * v2.54.0：节点列表的延迟红字阈值必须与剔除判定同口径（core_drop_latency_ms）。
 *
 * 旧代码在 /api/nodes 里读 legacy key `node_drop_latency_ms`，并把范围钳在 100–2000；
 * 现网 core 阈值 1500 / legacy 2000 时界面红字与抛弃判定不一致，默认 3000 更会被强转 2000。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createApp } from '@/api/routes';
import { createAuthService, createPasswordHash } from '@/services/auth.service';
import { createSubscriptionService } from '@/services/subscription.service';
import { createConfigService } from '@/services/config.service';
import { createNode, nodeFingerprint, type Node } from '@/models/node';
import { countryDisplayName } from '@/data/country-codes';

const SERVER = 'thr.example.com';
const mkNode = (): Node =>
  createNode({
    id: 'n-thr',
    name: 'THR',
    protocol: 'vless',
    server: SERVER,
    port: 443,
    uuid: 'uuid-thr',
    metadata: { source: 'test', originalName: 'THR', tags: [] },
  } as Partial<Node> & { name: string });

interface NodesResponse {
  data: Array<{ dropped: boolean; fingerprint: string }>;
  stats: { dropLatencyMs: number };
}

describe('/api/nodes：dropLatencyMs 与 core_drop_latency_ms 同口径', () => {
  let kv: MemoryKvAdapter;
  let repos: ReturnType<typeof createRepositories>;
  let headers: Record<string, string>;
  let app: ReturnType<typeof createApp>;
  let fp: string;

  const getNodes = async () => {
    const res = await app.request('/api/nodes', { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as NodesResponse;
  };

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
    headers = { Cookie: `sub_session=${token}`, 'Content-Type': 'application/json' };

    const node = mkNode();
    fp = nodeFingerprint(node);
    await repos.nodes.setBySubscription('sub-1', [node]);
    await repos.settings.set(`ip_geo:${SERVER}`, `${Date.now()}|${countryDisplayName('HK')}`);
    await kv.put(`health:latest:${fp}`, JSON.stringify({
      nodeId: node.id,
      fingerprint: fp,
      timestamp: Date.now(),
      tcpLatency: 3000,
      tlsLatency: null,
      httpLatency: null,
      status: 'alive',
      tlsApplicable: false,
      error: null,
      score: 60,
      statusMachine: 'active',
    }));
  });

  it('core=5000（legacy=2000）→ 3000ms 节点不标 dropped，stats 返回 5000', async () => {
    await repos.settings.set('core_drop_latency_ms', '5000');
    await repos.settings.set('node_drop_latency_ms', '2000');
    const body = await getNodes();
    expect(body.stats.dropLatencyMs).toBe(5000);
    expect(body.data[0].dropped).toBe(false);
  });

  it('core=1500（legacy=2000）→ 3000ms 节点被标 dropped，stats 返回 1500', async () => {
    await repos.settings.set('core_drop_latency_ms', '1500');
    await repos.settings.set('node_drop_latency_ms', '2000');
    const body = await getNodes();
    expect(body.stats.dropLatencyMs).toBe(1500);
    expect(body.data[0].dropped).toBe(true);
  });

  it('未设置时默认 3000（不再被旧范围钳成 2000）', async () => {
    const body = await getNodes();
    expect(body.stats.dropLatencyMs).toBe(3000);
  });
});
