/**
 * P0-A：/api/nodes 必须直接返回健康时间戳，供前端派生 state.nodeHealth，
 * 避免节点页再发一次批量 /api/nodes/health。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import { createApp } from '@/api/routes';
import { createAuthService, createPasswordHash } from '@/services/auth.service';
import { createSubscriptionService } from '@/services/subscription.service';
import { createConfigService } from '@/services/config.service';
import { createNode, nodeFingerprint } from '@/models/node';
import { KV_KEYS } from '@/models/config';

describe('P0-A：节点 API 健康时间戳', () => {
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let kv: MemoryKvAdapter;
  let repos: ReturnType<typeof createRepositories>;

  const executionCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as Parameters<typeof app.request>[3];

  const request = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        ...(init.headers as Record<string, string> | undefined),
      },
    }, {}, executionCtx);

  beforeEach(async () => {
    kv = new MemoryKvAdapter();
    repos = createRepositories(kv);
    const { hash, salt } = await createPasswordHash('test-pass');
    await kv.put('admin:hash', JSON.stringify({ hash, salt }));
    await kv.put('admin:username', 'admin');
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
      body: JSON.stringify({ username: 'admin', password: 'test-pass' }),
    });
    const { data } = (await login.json()) as { data: { token: string } };
    cookie = `sub_session=${data.token}`;
  });

  it('有健康记录的节点返回 healthTimestamp；未探测节点为 null', async () => {
    const alive = createNode({
      id: 'n-alive', name: 'alive', protocol: 'vless', server: '10.0.0.1', port: 443,
      uuid: 'u1', metadata: { source: 'test', originalName: 'alive', tags: [] },
    });
    const fresh = createNode({
      id: 'n-fresh', name: 'fresh', protocol: 'vless', server: '10.0.0.2', port: 443,
      uuid: 'u2', metadata: { source: 'test', originalName: 'fresh', tags: [] },
    });
    await repos.nodes.setBySubscription('sub1', [alive, fresh]);

    const fp = nodeFingerprint(alive);
    await kv.put(KV_KEYS.healthLatest(fp), JSON.stringify({
      nodeId: alive.id, fingerprint: fp, timestamp: 123456789,
      tcpLatency: 88, tlsLatency: null, httpLatency: null,
      tlsApplicable: false, error: null, score: 96,
      status: 'alive', statusMachine: 'active',
    }));

    const res = await request('/api/nodes');
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    const byServer = new Map(body.data.map((n) => [n.server, n]));

    expect(byServer.get('10.0.0.1')?.healthTimestamp).toBe(123456789);
    expect(byServer.get('10.0.0.1')?.healthStatus).toBe('alive');
    expect(byServer.get('10.0.0.1')?.latency).toBe(88);

    expect(byServer.get('10.0.0.2')?.healthTimestamp).toBeNull();
    expect(byServer.get('10.0.0.2')?.healthStatus).toBeNull();
    expect(byServer.get('10.0.0.2')?.latency).toBeNull();
  });

  it('单节点健康历史接口仍可用（不删除 /nodes/health?fingerprint）', async () => {
    const node = createNode({
      id: 'n-hist', name: 'hist', protocol: 'vless', server: '10.0.0.3', port: 443,
      uuid: 'u3', metadata: { source: 'test', originalName: 'hist', tags: [] },
    });
    await repos.nodes.setBySubscription('sub1', [node]);
    const fp = nodeFingerprint(node);
    await kv.put(KV_KEYS.healthHistory(fp, 1000), JSON.stringify({
      nodeId: node.id, fingerprint: fp, timestamp: 1000,
      tcpLatency: 10, tlsLatency: null, httpLatency: null,
      tlsApplicable: false, error: null, score: 80, status: 'alive',
    }));

    const res = await request(`/api/nodes/health?fingerprint=${encodeURIComponent(fp)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { data: unknown[] };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBe(1);
  });
});
