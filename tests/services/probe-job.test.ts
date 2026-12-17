/**
 * v2.54.0：手动测速后台任务 + 增量 memo 语义。
 *
 * 背景：旧实现 POST /api/nodes/probe 同步 await 整轮 463 节点测速（约 4.4 分钟），
 * 前端 180s 超时判失败；重复点击会排队多轮。现在改为：
 *   startProbeJob → 立即返回 job；getProbeJob 轮询进度/结果；运行中再次 start 不排队。
 * 同时：核心失败（unknown）的节点不得写入 probe:tested_hashes，否则增量测速会跳过它们。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryKvAdapter } from '@/storage/kv';
import {
  probeAllNodes,
  startProbeJob,
  getProbeJob,
  isProbeBusy,
  nodeFingerprint,
} from '@/services/node-probe.service';
import { setCoreProbeRunnerForTest, type CoreProbeOptions } from '@/services/core-probe.service';
import { createNode, type Node } from '@/models/node';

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

const outcomeFor = (n: Node, status: 'alive' | 'dead' | 'unknown', latency: number | null) => ({
  nodeId: n.id,
  fingerprint: nodeFingerprint(n),
  latency,
  status,
  error: status === 'alive' ? null : status === 'unknown' ? 'fake core failure' : 'fake dead',
  timestamp: Date.now(),
});

afterEach(() => {
  setCoreProbeRunnerForTest(null);
  vi.restoreAllMocks();
});

describe('startProbeJob：后台测速任务', () => {
  it('立即返回 job；运行中再次 start 不排队第二轮；完成后可轮询到 done + 统计，历史只写一轮', async () => {
    const kv = new MemoryKvAdapter();
    const nodes = [mkNode('a', '10.0.0.1'), mkNode('b', '10.0.0.2')];

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let rounds = 0;
    setCoreProbeRunnerForTest(async (ns) => {
      rounds++;
      await gate;
      return {
        outcomes: ns.map((n) => outcomeFor(n, 'alive', 120)),
        coreOk: true,
        error: null,
      };
    });

    const first = startProbeJob(nodes, kv);
    expect(first.started).toBe(true);
    expect(['queued', 'running']).toContain(first.job.status);
    expect(first.job.total).toBe(2);

    // 运行中再次启动：附着到现有任务，不启动第二轮
    const second = startProbeJob(nodes, kv);
    expect(second.started).toBe(false);
    expect(second.job.id).toBe(first.job.id);

    await vi.waitFor(() => expect(isProbeBusy()).toBe(true));
    release();
    await vi.waitFor(() => expect(getProbeJob()?.status).toBe('done'));

    const job = getProbeJob()!;
    expect(job.id).toBe(first.job.id);
    expect(job.stats?.total).toBe(2);
    expect(job.stats?.alive).toBe(2);
    expect(job.total).toBe(2);
    expect(job.completed).toBe(2);
    expect(job.finishedAt).toBeGreaterThan(0);
    expect(rounds).toBe(1);
    // 只有一轮健康历史 → 没有重复记账
    expect((await kv.list('health:hist:')).length).toBe(2);
    await vi.waitFor(() => expect(isProbeBusy()).toBe(false));
  });

  it('任务结束后可以重新启动新任务', async () => {
    const kv = new MemoryKvAdapter();
    const nodes = [mkNode('a', '10.0.0.9')];
    setCoreProbeRunnerForTest(async (ns) => ({
      outcomes: ns.map((n) => outcomeFor(n, 'alive', 88)),
      coreOk: true,
      error: null,
    }));

    expect(startProbeJob(nodes, kv).started).toBe(true);
    await vi.waitFor(() => expect(getProbeJob()?.status).toBe('done'));
    const id1 = getProbeJob()!.id;

    const again = startProbeJob(nodes, kv);
    expect(again.started).toBe(true);
    expect(again.job.id).not.toBe(id1);
    await vi.waitFor(() => expect(getProbeJob()?.status).toBe('done'));
  });
});

describe('增量测速 memo：unknown 结果不得被记为已测', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockImplementation(() => 1_760_000_000_000 + Math.floor(Math.random() * 1000));
  });

  it('核心失败（unknown）→ 不写 memo / 不写健康；下一轮增量会重新选中该节点', async () => {
    const kv = new MemoryKvAdapter();
    const node = mkNode('c', '10.0.0.3');
    let call = 0;
    const runner = vi.fn(async (ns: Node[], _opts?: CoreProbeOptions) => {
      call++;
      const status = call === 1 ? ('unknown' as const) : ('alive' as const);
      return {
        outcomes: ns.map((n) => outcomeFor(n, status, status === 'alive' ? 99 : null)),
        coreOk: status === 'alive',
        error: status === 'alive' ? null : 'core start failed',
      };
    });
    setCoreProbeRunnerForTest(runner);

    // 第一轮：全量，核心失败 → unknown
    await probeAllNodes([node], kv, 24, { full: true });
    expect(await kv.get('probe:tested_hashes')).toBe('{}');
    expect((await kv.list('health:latest:')).length).toBe(0);

    // 第二轮：增量（非 full）→ 节点未被记为已测，必须重新选中并测试
    await probeAllNodes([node], kv, 24, {});
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1][0]).toHaveLength(1);

    const memo = JSON.parse((await kv.get('probe:tested_hashes')) ?? '{}') as Record<string, string>;
    expect(Object.keys(memo)).toEqual([nodeFingerprint(node)]);
  });
});
