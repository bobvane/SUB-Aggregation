import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryKvAdapter, createRepositories } from '@/storage/kv';
import {
  startThroughputJob,
  getThroughputJob,
  isThroughputBusy,
  getFailedThroughputFingerprints,
  getFreshThroughputPassedFingerprints,
  getStoredThroughputSummary,
  setThroughputRunnerForTest,
  resetThroughputStateForTest,
  THROUGHPUT_STAGE1_BYTES,
  THROUGHPUT_STAGE2_BYTES,
  THROUGHPUT_RESULT_TTL_MS,
  type ThroughputLatest,
  type ThroughputStageResult,
} from '@/services/throughput-probe.service';
import { createNode, nodeFingerprint, type Node } from '@/models/node';
import { KV_KEYS } from '@/models/config';
import { createConfigService } from '@/services/config.service';
import { parseYaml } from '@/generator/yaml-serializer';
import { countryDisplayName } from '@/data/country-codes';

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

const stage = (completed: boolean, bytes: number, expected: number, error: string | null = null): ThroughputStageResult => ({
  bytes,
  expectedBytes: expected,
  ttfbMs: 100,
  totalMs: 1000,
  mbps: completed ? 80 : null,
  completed,
  error,
});

const resultFor = (
  n: Node,
  passed4: boolean,
  passed10: boolean,
  bytes4 = passed4 ? THROUGHPUT_STAGE1_BYTES : 12345,
  bytes10 = passed10 ? THROUGHPUT_STAGE2_BYTES : passed4 ? 999999 : 0
): ThroughputLatest => ({
  nodeId: n.id,
  fingerprint: nodeFingerprint(n),
  timestamp: Date.now(),
  url: 'https://proof.ovh.net/files/10Mb.dat',
  ok: passed4 && passed10,
  mbps: passed10 ? 12.4 : null,
  passed4,
  passed10,
  stage4: passed4
    ? stage(true, bytes4, THROUGHPUT_STAGE1_BYTES)
    : stage(false, bytes4, THROUGHPUT_STAGE1_BYTES, '超时'),
  stage10: passed4
    ? (passed10
      ? stage(true, bytes10, THROUGHPUT_STAGE2_BYTES)
      : stage(false, bytes10, THROUGHPUT_STAGE2_BYTES, '超时'))
    : null,
  error: passed4 && passed10 ? null : (passed4 ? '超时' : '4MB 超时'),
});

beforeEach(() => {
  resetThroughputStateForTest();
});
afterEach(() => {
  resetThroughputStateForTest();
  vi.restoreAllMocks();
});

describe('throughput probe job', () => {
  it('4MB 通过 → 10MB 通过：写入结果、汇总与流量；失败指纹排除', async () => {
    const kv = new MemoryKvAdapter();
    const nodes = [mkNode('ok', '10.0.0.1'), mkNode('bad4', '10.0.0.2'), mkNode('bad10', '10.0.0.3')];
    setThroughputRunnerForTest(async (ns, _settings, onResult) => {
      const rs = [
        resultFor(ns[0], true, true),
        resultFor(ns[1], false, false),
        resultFor(ns[2], true, false),
      ];
      for (const r of rs) onResult?.(r);
      return rs;
    });

    const started = startThroughputJob(nodes, kv);
    expect(started.started).toBe(true);
    await vi.waitFor(() => expect(getThroughputJob()?.status).toBe('done'));

    const job = getThroughputJob()!;
    expect(job.total).toBe(3);
    expect(job.completed).toBe(3);
    expect(job.passed4).toBe(2);
    expect(job.failed4).toBe(1);
    expect(job.passed10).toBe(1);
    expect(job.failed10).toBe(1);
    expect(job.bytesTotal).toBe(THROUGHPUT_STAGE1_BYTES * 2 + 12345 + THROUGHPUT_STAGE2_BYTES + 999999);

    const failed = await getFailedThroughputFingerprints(kv);
    expect(failed.has(nodeFingerprint(nodes[0]))).toBe(false);
    expect(failed.has(nodeFingerprint(nodes[1]))).toBe(true);
    expect(failed.has(nodeFingerprint(nodes[2]))).toBe(true);

    const summary = await getStoredThroughputSummary(kv);
    expect(summary?.passed10).toBe(1);
    expect(summary?.bytesTotal).toBe(job.bytesTotal);
  });

  it('全部 4MB 失败：任务中止，不写入淘汰结果（避免误清空配置）', async () => {
    const kv = new MemoryKvAdapter();
    const nodes = [mkNode('a', '10.0.0.1'), mkNode('b', '10.0.0.2')];
    setThroughputRunnerForTest(async (ns, _settings, onResult) => {
      const rs = ns.map((n) => resultFor(n, false, false));
      for (const r of rs) onResult?.(r);
      return rs;
    });

    startThroughputJob(nodes, kv);
    await vi.waitFor(() => expect(getThroughputJob()?.status).toBe('error'));
    expect(getThroughputJob()?.error).toContain('4MB');
    expect((await kv.list('throughput:latest:')).length).toBe(0);
    expect((await getFailedThroughputFingerprints(kv)).size).toBe(0);
  });

  it('运行中再次启动不排队；完成后可重新启动', async () => {
    const kv = new MemoryKvAdapter();
    const nodes = [mkNode('a', '10.0.0.1')];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    setThroughputRunnerForTest(async (ns, _settings, onResult) => {
      await gate;
      const rs = [resultFor(ns[0], true, true)];
      onResult?.(rs[0]);
      return rs;
    });

    const first = startThroughputJob(nodes, kv);
    const second = startThroughputJob(nodes, kv);
    expect(second.started).toBe(false);
    expect(second.job.id).toBe(first.job.id);
    expect(isThroughputBusy()).toBe(true);
    release();
    await vi.waitFor(() => expect(getThroughputJob()?.status).toBe('done'));
    await vi.waitFor(() => expect(isThroughputBusy()).toBe(false));

    setThroughputRunnerForTest(async (ns, _settings, onResult) => {
      const r = resultFor(ns[0], true, true);
      onResult?.(r);
      return [r];
    });
    expect(startThroughputJob(nodes, kv).started).toBe(true);
    await vi.waitFor(() => expect(getThroughputJob()?.status).toBe('done'));
  });

  it('7 天内已通过的节点会进入跳过集合；失败/过期不跳过', async () => {
    const kv = new MemoryKvAdapter();
    const good = mkNode('good', '10.0.0.1');
    const bad = mkNode('bad', '10.0.0.2');
    const oldGood = mkNode('old-good', '10.0.0.3');
    const g = resultFor(good, true, true);
    const b = resultFor(bad, false, false);
    const og = resultFor(oldGood, true, true);
    og.timestamp = Date.now() - THROUGHPUT_RESULT_TTL_MS - 1;
    await kv.put(KV_KEYS.throughputLatest(g.fingerprint), JSON.stringify(g));
    await kv.put(KV_KEYS.throughputLatest(b.fingerprint), JSON.stringify(b));
    await kv.put(KV_KEYS.throughputLatest(og.fingerprint), JSON.stringify(og));
    const passed = await getFreshThroughputPassedFingerprints(kv);
    expect(passed.has(g.fingerprint)).toBe(true);
    expect(passed.has(b.fingerprint)).toBe(false);
    expect(passed.has(og.fingerprint)).toBe(false);
  });

  it('startThroughputJob 记录 skipped 数（复用已通过节点时不重复计数）', async () => {
    const kv = new MemoryKvAdapter();
    const nodes = [mkNode('new', '10.0.0.1')];
    setThroughputRunnerForTest(async (ns, _settings, onResult) => {
      const r = resultFor(ns[0], true, true);
      onResult?.(r);
      return [r];
    });
    startThroughputJob(nodes, kv, { skipped: 293 });
    await vi.waitFor(() => expect(getThroughputJob()?.status).toBe('done'));
    expect(getThroughputJob()?.skipped).toBe(293);
    expect(getThroughputJob()?.total).toBe(1);
    expect((await getStoredThroughputSummary(kv))?.skipped).toBe(293);
  });

  it('结果超过 7 天过期后不再用于淘汰', async () => {
    const kv = new MemoryKvAdapter();
    const n = mkNode('old', '10.0.0.1');
    const old = resultFor(n, false, false);
    old.timestamp = Date.now() - THROUGHPUT_RESULT_TTL_MS - 1000;
    await kv.put(KV_KEYS.throughputLatest(old.fingerprint), JSON.stringify(old));
    expect((await getFailedThroughputFingerprints(kv)).size).toBe(0);
  });
});

describe('throughput filter in generated config', () => {
  it('筛选启用后仅可用节点进配置：通过/锁定保留，失败/未测剔除', async () => {
    const kv = new MemoryKvAdapter();
    const repos = createRepositories(kv);
    const passed = mkNode('passed', 'passed.example.com');
    const failed = mkNode('failed', 'failed.example.com');
    const lockedBad = mkNode('locked-bad', 'locked.example.com');
    const untested = mkNode('untested', 'untested.example.com');
    await repos.nodes.setBySubscription('sub1', [passed, failed, lockedBad, untested]);
    for (const n of [passed, failed, lockedBad, untested]) {
      await repos.settings.set(`ip_geo:${n.server}`, `${Date.now()}|${countryDisplayName('HK')}`);
    }
    await repos.settings.set('locked_nodes', JSON.stringify([nodeFingerprint(lockedBad)]));
    const p = resultFor(passed, true, true);
    const b = resultFor(failed, false, false);
    const lb = resultFor(lockedBad, true, false);
    await kv.put(KV_KEYS.throughputLatest(p.fingerprint), JSON.stringify(p));
    await kv.put(KV_KEYS.throughputLatest(b.fingerprint), JSON.stringify(b));
    await kv.put(KV_KEYS.throughputLatest(lb.fingerprint), JSON.stringify(lb));

    const svc = createConfigService(repos, kv);
    const parsed = parseYaml(await svc.generate('mihomo')) as Record<string, unknown>;
    const servers = ((parsed.proxies as Array<Record<string, unknown>>) || []).map((x) => String(x.server));
    expect(servers).toContain('passed.example.com');
    expect(servers).toContain('locked.example.com');
    expect(servers).not.toContain('failed.example.com');
    expect(servers).not.toContain('untested.example.com');
  });

  it('没有任何吞吐结果时沿用旧规则（地区/延迟筛选后全部输出）', async () => {
    const kv = new MemoryKvAdapter();
    const repos = createRepositories(kv);
    const a = mkNode('a', 'a.example.com');
    const b = mkNode('b', 'b.example.com');
    await repos.nodes.setBySubscription('sub1', [a, b]);
    for (const n of [a, b]) {
      await repos.settings.set(`ip_geo:${n.server}`, `${Date.now()}|${countryDisplayName('HK')}`);
    }
    const svc = createConfigService(repos, kv);
    const parsed = parseYaml(await svc.generate('mihomo')) as Record<string, unknown>;
    const servers = ((parsed.proxies as Array<Record<string, unknown>>) || []).map((x) => String(x.server));
    expect(servers).toContain('a.example.com');
    expect(servers).toContain('b.example.com');
  });
});
