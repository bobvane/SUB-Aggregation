/**
 * 链式实验（v2.51.6）回归：
 * - 只读 WARP 实验 + 家宽实验的数据
 * - 一个 WARP 入口 × N 个家宽出口 → N 条 dialer-proxy 链
 * - 配置包含国家组、lazy AUTO，且不写 nodes/health/settings
 * - 链式测试任务生命周期
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FetchFn } from '@/engine/http-client';
import type { KVStorage } from '@/storage/kv';
import {
  CHAIN_LAB_LAST_TEST_KEY,
  CHAIN_TEST_ATTEMPTS,
  CHAIN_TEST_TIMEOUT_MS,
  buildChainLabConfig,
  buildHomeExitTestConfig,
  buildWarpEntriesTestConfig,
  buildWarpEntryTestConfig,
  cancelChainTestJob,
  getChainTestJob,
  mergeChainTestJob,
  readChainLabStatus,
  resetChainTestStateForTest,
  setChainTestRunnerForTest,
  startChainTest,
  toChainWarpMeta,
  waitForChainTestJob,
  type ChainLabConfigResult,
  type ChainTestRunner,
} from '@/services/chain-lab.service';
import {
  HOME_LAB_OVPN_PREFIX,
  saveHomeLabNodes,
  type HomeLabNode,
} from '@/services/home-lab.service';
import {
  generateMasqueNodes,
  saveWarpLabNodes,
  type WarpLabAccount,
} from '@/services/warp-lab.service';

const account: WarpLabAccount = {
  id: 'dev-12345678',
  token: 'token-abc',
  privateKey: 'cHJpdmF0ZQ==',
  peerPublicKey: 'cGVlcg==',
  ipv4: '172.16.0.2',
  ipv6: 'fd01::2',
  registeredAt: 1_700_000_000_000,
};

const OVPN = `client
dev tun
proto tcp
remote 1.2.3.4 443
<ca>
CA
</ca>
<cert>
CERT
</cert>
<key>
KEY
</key>
`;

function makeStorage(): KVStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => { map.set(k, v); },
    delete: async (k) => { map.delete(k); },
    list: async (prefix) => [...map.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
  } as KVStorage & { map: Map<string, string> };
}

function homeNode(id: string, cc: string, ip: string, port = 443): HomeLabNode {
  return {
    id,
    ip,
    port,
    proto: 'tcp',
    countryShort: cc,
    countryLong: cc === 'JP' ? 'Japan' : 'United States',
    operator: 'test',
    hostName: `vpn${ip}`,
    score: 100,
    pingMs: 30,
    speedBps: 1000,
    sessions: 1,
    uptime: 100,
    class: 'residential',
    confidence: 80,
    reasons: [],
    intel: null,
    tcp: { reachable: true, latencyMs: 20, checkedAt: Date.now() },
    lastSeenAt: Date.now(),
  };
}

async function seed(storage: KVStorage) {
  const [warpNode] = generateMasqueNodes(account, {
    endpoints: ['162.159.198.1:443'],
    h2: false,
    h3: true,
  });
  await saveWarpLabNodes(storage, [warpNode]);
  const jp = homeNode('jp-1.2.3.4-443', 'JP', '1.2.3.4');
  const us = homeNode('us-5.6.7.8-443', 'US', '5.6.7.8');
  await saveHomeLabNodes(storage, [jp, us]);
  await storage.put(HOME_LAB_OVPN_PREFIX + jp.id, OVPN);
  await storage.put(HOME_LAB_OVPN_PREFIX + us.id, OVPN.replace('1.2.3.4', '5.6.7.8'));
  return { warpNode, jp, us };
}

const failFetch: FetchFn = async () => new Response('down', { status: 500 });

describe('跳速 API 参数边界', () => {
  it('timeout 不超过 mihomo 的 int16 上限，且保留重试', () => {
    expect(CHAIN_TEST_TIMEOUT_MS).toBeLessThanOrEqual(32767);
    expect(CHAIN_TEST_ATTEMPTS).toBeGreaterThanOrEqual(2);
  });
});

describe('链式配置生成', () => {
  it('一个 WARP 入口 + 多个家宽出口 → 每条链带 dialer-proxy，并复用主输出模板', async () => {
    const storage = makeStorage();
    const { warpNode } = await seed(storage);
    const result = await buildChainLabConfig(storage, failFetch, warpNode.id, [
      'jp-1.2.3.4-443',
      'us-5.6.7.8-443',
    ]);
    expect(result.included).toBe(2);
    expect(result.total).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.chains.map((c) => c.countryShort).sort()).toEqual(['JP', 'US']);
    expect(result.countries).toEqual([
      { code: 'JP', count: 1 },
      { code: 'US', count: 1 },
    ]);
    expect(result.yaml).toContain('type: masque');
    expect(result.yaml).toContain('type: openvpn');
    expect(result.yaml).toContain(`dialer-proxy: ${warpNode.name}`);
    expect(result.yaml).toContain('mtu: 1200');
    expect(result.yaml).toContain('name: Chain-JP-1.2.3.4-443');
    expect(result.yaml).toContain('name: Chain-US-5.6.7.8-443');
    expect(result.yaml).toContain('GEOSITE,youtube,YouTube');
    expect(result.chains[0].yaml).toContain('type: masque');
    expect(result.chains[0].yaml).toContain('type: openvpn');
    expect(result.chains[0].yaml).toContain(`dialer-proxy: ${warpNode.name}`);
    expect(result.yaml).toContain('name: 漏网之鱼');
    expect(result.yaml).toContain('name: GLOBAL');
    expect(result.yaml).toContain('name: 自动选择');
    const parsed = parse(result.yaml) as {
      'proxy-groups': Array<{ name: string; proxies: string[] }>;
    };
    const auto = parsed['proxy-groups'].find((g) => g.name === '自动选择');
    expect(auto?.proxies).toContain('Chain-JP-1.2.3.4-443');
    expect(auto?.proxies).toContain('Chain-US-5.6.7.8-443');
    // WARP 入口只作为 dialer-proxy，不能进 AUTO / 手动切换
    expect(auto?.proxies).not.toContain(warpNode.name);
    const manual = parsed['proxy-groups'].find((g) => g.name === '手动切换');
    expect(manual?.proxies).not.toContain(warpNode.name);
  });

  it('只导出选中的出口；缺失 .ovpn 时计为 skipped', async () => {
    const storage = makeStorage();
    const { warpNode } = await seed(storage);
    const result = await buildChainLabConfig(storage, failFetch, warpNode.id, [
      'jp-1.2.3.4-443',
      'us-5.6.7.8-443',
    ]);
    expect(result.included).toBe(2);
    // 删掉 US 的缓存，再生成时只请求 JP；US 被跳过
    await storage.delete(HOME_LAB_OVPN_PREFIX + 'us-5.6.7.8-443');
    const partial = await buildChainLabConfig(storage, failFetch, warpNode.id, [
      'jp-1.2.3.4-443',
      'us-5.6.7.8-443',
    ]);
    expect(partial.included).toBe(1);
    expect(partial.skipped).toBe(1);
    expect(partial.chains[0].countryShort).toBe('JP');
    expect(partial.yaml).not.toContain('Chain-US-5.6.7.8-443');
  });

  it('入口测试配置只包含 WARP 节点', async () => {
    const storage = makeStorage();
    const { warpNode } = await seed(storage);
    const config = buildWarpEntryTestConfig(warpNode);
    expect(config.chains).toHaveLength(1);
    expect(config.chains[0].id).toBe(warpNode.id);
    expect(config.yaml).toContain('type: masque');
    expect(config.yaml).not.toContain('type: openvpn');
  });

  it('全部入口测试配置包含所有 WARP 节点', async () => {
    const storage = makeStorage();
    const { warpNode } = await seed(storage);
    const config = buildWarpEntriesTestConfig([warpNode]);
    expect(config.chains).toHaveLength(1);
    expect(config.chains[0].id).toBe(warpNode.id);
    expect(config.yaml).toContain('type: masque');
  });

  it('出口测试配置只包含选中的家宽 OpenVPN 节点', async () => {
    const storage = makeStorage();
    await seed(storage);
    const config = await buildHomeExitTestConfig(storage, failFetch, [
      'jp-1.2.3.4-443',
      'us-5.6.7.8-443',
    ]);
    expect(config.total).toBe(2);
    expect(config.chains).toHaveLength(2);
    expect(config.chains.map((c) => c.id).sort()).toEqual([
      'jp-1.2.3.4-443',
      'us-5.6.7.8-443',
    ]);
    expect(config.yaml).toContain('type: openvpn');
    expect(config.yaml).not.toContain('type: masque');
    expect(config.yaml).toContain('Exit-JP-1.2.3.4-443');
  });

  it('WARP 入口不存在时给出可读错误', async () => {
    const storage = makeStorage();
    await seed(storage);
    await expect(buildChainLabConfig(storage, failFetch, 'missing', ['jp-1.2.3.4-443'])).rejects.toThrow(
      /WARP 入口/
    );
  });

  it('状态接口只返回 WARP 元信息，不泄露 YAML/私钥', async () => {
    const storage = makeStorage();
    const { warpNode } = await seed(storage);
    await storage.put(
      CHAIN_LAB_LAST_TEST_KEY,
      JSON.stringify({
        id: 't1', state: 'success', total: 1, processed: 1, alive: 1, failed: 0,
        unknown: 0, startedAt: 1, finishedAt: 2, error: null, warpName: warpNode.name,
        results: [{ name: 'Chain-JP-1.2.3.4-443', countryShort: 'JP', status: 'alive', latency: 20, error: null, attempts: 1 }],
      })
    );
    const status = await readChainLabStatus(storage);
    expect(status.warpNodes).toHaveLength(1);
    expect(status.warpNodes[0]).toEqual(toChainWarpMeta(warpNode));
    expect(JSON.stringify(status.warpNodes)).not.toContain('private-key');
    expect(status.lastTest?.alive).toBe(1);
  });
});

describe('链式测试任务', () => {
  beforeEach(() => resetChainTestStateForTest());
  afterEach(() => resetChainTestStateForTest());

  const config: ChainLabConfigResult = {
    yaml: 'proxies: []\n',
    warp: { id: 'w', name: 'WARP-H3-01', transport: 'h3', server: '162.159.198.1', port: 443, sni: 'speed.cloudflare.com' },
    chains: [
      { name: 'Chain-JP-1.2.3.4-443', homeId: 'jp-1.2.3.4-443', countryShort: 'JP' },
      { name: 'Chain-US-5.6.7.8-443', homeId: 'us-5.6.7.8-443', countryShort: 'US' },
    ],
    countries: [{ code: 'JP', count: 1 }, { code: 'US', count: 1 }],
    total: 2,
    included: 2,
    skipped: 0,
    tlsAuth: 0,
    tlsCrypt: 0,
  };

  it('runner 结果映射为 alive / failed，并在结束时回调', async () => {
    let finished: string | null = null;
    const runner: ChainTestRunner = async (_yaml, chains, ctx) => {
      for (const c of chains) {
        ctx.onResult({
          name: c.name,
          countryShort: c.countryShort,
          status: c.countryShort === 'JP' ? 'alive' : 'failed',
          latency: c.countryShort === 'JP' ? 123 : null,
          error: c.countryShort === 'JP' ? null : 'timeout',
          attempts: 1,
        });
      }
      return { coreOk: true, error: null };
    };
    setChainTestRunnerForTest(runner);
    const job = startChainTest(config, {
      onFinish: async (j) => { finished = j.state; },
    });
    expect(job.total).toBe(2);
    const done = await waitForChainTestJob(job.id);
    expect(done?.state).toBe('success');
    expect(done?.alive).toBe(1);
    expect(done?.failed).toBe(1);
    expect(done?.processed).toBe(2);
    expect(finished).toBe('success');
  });

  it('层测试的 kind / timeout 会传给 runner，并写回结果', async () => {
    let seenKind: string | null = null;
    let seenTimeout: number | null = null;
    const runner: ChainTestRunner = async (_yaml, chains, ctx) => {
      seenKind = ctx.kind;
      seenTimeout = ctx.timeoutMs;
      for (const c of chains) {
        ctx.onResult({
          name: c.name,
          countryShort: c.countryShort,
          id: c.id,
          kind: ctx.kind,
          status: 'alive',
          latency: 12,
          error: null,
          attempts: 1,
        });
      }
      return { coreOk: true, error: null };
    };
    setChainTestRunnerForTest(runner);
    const job = startChainTest(
      {
        yaml: 'proxies: []\n',
        warpName: 'WARP-H3-01',
        chains: [{ name: 'WARP-H3-01', countryShort: 'WARP', id: 'w1' }],
      },
      {},
      { kind: 'warp', timeoutMs: 15000 }
    );
    expect(job.kind).toBe('warp');
    const done = await waitForChainTestJob(job.id);
    expect(done?.kind).toBe('warp');
    expect(seenKind).toBe('warp');
    expect(seenTimeout).toBe(15000);
    expect(done?.results[0]?.kind).toBe('warp');
    expect(done?.results[0]?.id).toBe('w1');
  });

  it('单条测试结果合并时保留其它链的旧记录', () => {
    const base = {
      id: 'j1', kind: 'chain' as const, state: 'success' as const,
      total: 2, processed: 2, alive: 2, failed: 0, unknown: 0,
      startedAt: 1, finishedAt: 2, error: null, warpName: 'W',
      results: [
        { name: 'A', countryShort: 'JP', status: 'alive' as const, latency: 10, error: null, attempts: 1 },
        { name: 'B', countryShort: 'US', status: 'alive' as const, latency: 20, error: null, attempts: 1 },
      ],
    };
    const next = {
      ...base,
      id: 'j2',
      total: 1,
      processed: 1,
      alive: 0,
      failed: 1,
      results: [
        { name: 'C', countryShort: 'RU', status: 'failed' as const, latency: null, error: 'timeout', attempts: 2 },
      ],
    };
    const merged = mergeChainTestJob(base, next);
    expect(merged.results.map((r) => r.name).sort()).toEqual(['A', 'B', 'C']);
    expect(merged.total).toBe(3);
    expect(merged.failed).toBe(1);
    expect(merged.alive).toBe(2);
  });

  it('取消后状态为 cancelled', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner: ChainTestRunner = async () => {
      await gate;
      return { coreOk: true, error: null };
    };
    setChainTestRunnerForTest(runner);
    const job = startChainTest(config);
    expect(cancelChainTestJob(job.id)).toBe(true);
    release();
    const done = await waitForChainTestJob(job.id);
    expect(done?.state).toBe('cancelled');
  });

  it('未知任务返回 null；重复测试被拒绝', async () => {
    expect(getChainTestJob('missing')).toBeNull();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    setChainTestRunnerForTest(async () => {
      await gate;
      return { coreOk: true, error: null };
    });
    const first = startChainTest(config);
    expect(() => startChainTest(config)).toThrow(/已有/);
    cancelChainTestJob(first.id);
    release();
    await waitForChainTestJob(first.id);
  });
});
