/**
 * 吞吐筛选服务：4MB 初筛 + 10MB 复核（串行）。
 *
 * 只对「已通过地区筛选 + 核心延迟阈值筛选」的候选节点执行；4MB/10MB 任一超时、
 * 中断或字节数不足即淘汰。结果写入 throughput:latest:{fingerprint}，供配置生成过滤
 * 与节点列表展示；不修改健康状态/延迟历史。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import net from 'node:net';
import { ProxyAgent } from 'undici';
import { Node, nodeFingerprint } from '@/models/node';
import { nodeToMihomoProxy } from '@/generator/mihomo';
import { generateYaml } from '@/generator/yaml-serializer';
import { resolveCorePath } from '@/services/core-probe.service';
import { invalidateSnapshotVersion } from '@/services/config-cache.service';
import { KV_KEYS } from '@/models/config';
import { logInfo, logWarn, logError } from './app-logger.service';

export const THROUGHPUT_TEST_URL_KEY = 'throughput_test_url';
export const THROUGHPUT_STAGE1_TIMEOUT_KEY = 'throughput_4mb_timeout_ms';
export const THROUGHPUT_STAGE2_TIMEOUT_KEY = 'throughput_10mb_timeout_ms';

export const DEFAULT_THROUGHPUT_TEST_URL = 'https://proof.ovh.net/files/10Mb.dat';
export const DEFAULT_THROUGHPUT_STAGE1_TIMEOUT_MS = 10000;
export const DEFAULT_THROUGHPUT_STAGE2_TIMEOUT_MS = 15000;
export const THROUGHPUT_STAGE1_BYTES = 4 * 1024 * 1024;
export const THROUGHPUT_STAGE2_BYTES = 10 * 1024 * 1024;
export const THROUGHPUT_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface ThroughputSettings {
  url: string;
  stage1TimeoutMs: number;
  stage2TimeoutMs: number;
}

export interface ThroughputStageResult {
  bytes: number;
  expectedBytes: number;
  ttfbMs: number | null;
  totalMs: number;
  mbps: number | null;
  completed: boolean;
  error: string | null;
}

export interface ThroughputLatest {
  nodeId: string;
  fingerprint: string;
  timestamp: number;
  url: string;
  ok: boolean;
  /** 10MB 通过时才有；否则 null（列表显示超时/—） */
  mbps: number | null;
  passed4: boolean;
  passed10: boolean;
  stage4: ThroughputStageResult;
  stage10: ThroughputStageResult | null;
  error: string | null;
}

export interface ThroughputSummary {
  timestamp: number;
  total: number;
  skipped: number;
  passed4: number;
  failed4: number;
  passed10: number;
  failed10: number;
  bytesTotal: number;
  error: string | null;
}

export type ThroughputJobStatus = 'queued' | 'running' | 'done' | 'error';

export interface ThroughputRecentItem {
  name: string;
  stage: '4mb' | '10mb';
  ok: boolean;
  mbps: number | null;
  bytes: number;
  error: string | null;
  timestamp: number;
}

export interface ThroughputJobView {
  id: string;
  status: ThroughputJobStatus;
  startedAt: number;
  finishedAt: number | null;
  total: number;
  skipped: number;
  completed: number;
  passed4: number;
  failed4: number;
  passed10: number;
  failed10: number;
  bytesTotal: number;
  bytes4Total: number;
  bytes10Total: number;
  phase: 'queued' | '4mb' | '10mb' | 'done';
  current: string | null;
  currentIndex: number;
  recent: ThroughputRecentItem[];
  error: string | null;
}

type KVLike = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  list(prefix: string): Promise<Array<{ key: string }>>;
  listValues?: (prefix: string) => Promise<Array<{ key: string; value: string }>>;
};

function parseSettings(rawUrl: string | null, raw1: string | null, raw2: string | null): ThroughputSettings {
  const url = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : DEFAULT_THROUGHPUT_TEST_URL;
  const n1 = Number(raw1);
  const n2 = Number(raw2);
  return {
    url,
    stage1TimeoutMs: Number.isFinite(n1) && n1 >= 3000 && n1 <= 120000 ? Math.round(n1) : DEFAULT_THROUGHPUT_STAGE1_TIMEOUT_MS,
    stage2TimeoutMs: Number.isFinite(n2) && n2 >= 3000 && n2 <= 180000 ? Math.round(n2) : DEFAULT_THROUGHPUT_STAGE2_TIMEOUT_MS,
  };
}

export async function readThroughputSettings(storage: { get(key: string): Promise<string | null> }): Promise<ThroughputSettings> {
  const [u, t1, t2] = await Promise.all([
    storage.get(KV_KEYS.setting(THROUGHPUT_TEST_URL_KEY)),
    storage.get(KV_KEYS.setting(THROUGHPUT_STAGE1_TIMEOUT_KEY)),
    storage.get(KV_KEYS.setting(THROUGHPUT_STAGE2_TIMEOUT_KEY)),
  ]);
  return parseSettings(u, t1, t2);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForController(port: number, secret: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      // 必须等 /proxies/probe 已加载（/version 会比配置装载更早返回，直接 select 会 404）
      const res = await fetch(`http://127.0.0.1:${port}/proxies/probe`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function selectProbeNode(port: number, secret: string, name: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/proxies/probe`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`选择测速节点失败 (HTTP ${res.status})`);
}

async function downloadStage(
  proxyPort: number,
  url: string,
  range: string | null,
  expectedBytes: number,
  timeoutMs: number
): Promise<ThroughputStageResult> {
  const agent = new ProxyAgent(`http://127.0.0.1:${proxyPort}`);
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const started = performance.now();
  let bytes = 0;
  let ttfbMs: number | null = null;
  let error: string | null = null;
  try {
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
    if (range) headers.Range = range;
    const res = await fetch(url, {
      headers,
      signal: ac.signal,
      dispatcher: agent,
    } as unknown as RequestInit);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) throw new Error('响应无正文');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (ttfbMs === null) ttfbMs = performance.now() - started;
      bytes += value.byteLength;
      if (bytes >= expectedBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
    }
  } catch (e) {
    error = timedOut ? '超时' : ((e as Error).message || '下载失败');
  } finally {
    clearTimeout(timer);
    try { await agent.close(); } catch { /* ignore */ }
  }
  const totalMs = Math.max(1, Math.round(performance.now() - started));
  const completed = !error && bytes >= expectedBytes;
  if (!completed && !error) error = `下载不完整 (${bytes}/${expectedBytes})`;
  const mbps = totalMs > 0 ? (bytes * 8) / 1000 / totalMs : null;
  return {
    bytes,
    expectedBytes,
    ttfbMs: ttfbMs === null ? null : Math.round(ttfbMs),
    totalMs,
    mbps,
    completed,
    error,
  };
}

function emptyStage(expected: number): ThroughputStageResult {
  return { bytes: 0, expectedBytes: expected, ttfbMs: null, totalMs: 0, mbps: null, completed: false, error: '未执行' };
}

/**
 * 实际执行吞吐探测：启动临时 mihomo，经 mixed 端口按顺序下载。
 * onResult 每完成一个节点即回调（用于后台任务进度）。
 */
export async function runThroughputProbe(
  nodes: Node[],
  settings: ThroughputSettings,
  onResult?: (r: ThroughputLatest) => void,
  onProgress?: (p: { index: number; total: number; name: string; phase: '4mb' | '10mb' }) => void
): Promise<ThroughputLatest[]> {
  const results: ThroughputLatest[] = [];
  const corePath = resolveCorePath();
  if (!corePath) {
    for (const n of nodes) {
      const r = buildResult(n, settings.url, emptyStage(THROUGHPUT_STAGE1_BYTES), null, '测速核心未安装（缺少 mihomo 二进制）');
      results.push(r);
      onResult?.(r);
    }
    return results;
  }
  if (nodes.length === 0) return results;

  const controllerPort = await getFreePort();
  const mixedPort = await getFreePort();
  const secret = randomBytes(16).toString('hex');
  const home = join(tmpdir(), `mihomo-throughput-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(home, { recursive: true });
  const configPath = join(home, 'config.yaml');

  const proxies = nodes.map((n, i) => ({ ...nodeToMihomoProxy(n), name: `n${i}` }));
  const hasEch = proxies.some((p) => Boolean((p as Record<string, unknown>)['ech-opts']));
  const probeConfig: Record<string, unknown> = {
    'mixed-port': mixedPort,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'silent',
    'external-controller': `127.0.0.1:${controllerPort}`,
    secret,
    proxies,
    'proxy-groups': [{ name: 'probe', type: 'select', proxies: proxies.map((p) => p.name) }],
    rules: ['MATCH,probe'],
  };
  if (hasEch) {
    probeConfig.dns = {
      enable: true,
      'default-nameserver': ['223.5.5.5', '119.29.29.29'],
      'proxy-server-nameserver': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
      nameserver: ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
    };
  }
  writeFileSync(configPath, generateYaml(probeConfig), 'utf8');

  const child: ChildProcess = spawn(corePath, ['-f', configPath, '-d', home], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (d) => {
    stderr += String(d);
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });
  let exited = false;
  child.once('exit', () => { exited = true; });

  try {
    const ready = await waitForController(controllerPort, secret, 8000);
    if (!ready || exited) {
      const err = stderr.trim() || '测速核心启动失败';
      for (const n of nodes) {
        const r = buildResult(n, settings.url, emptyStage(THROUGHPUT_STAGE1_BYTES), null, err);
        results.push(r);
        onResult?.(r);
      }
      return results;
    }
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      onProgress?.({ index: i, total: nodes.length, name: n.name, phase: '4mb' });
      try {
        await selectProbeNode(controllerPort, secret, `n${i}`);
      } catch (e) {
        const r = buildResult(n, settings.url, emptyStage(THROUGHPUT_STAGE1_BYTES), null, (e as Error).message);
        results.push(r);
        onResult?.(r);
        continue;
      }
      const stage4 = await downloadStage(
        mixedPort,
        settings.url,
        `bytes=0-${THROUGHPUT_STAGE1_BYTES - 1}`,
        THROUGHPUT_STAGE1_BYTES,
        settings.stage1TimeoutMs
      );
      if (!stage4.completed) {
        const r = buildResult(n, settings.url, stage4, null, stage4.error || '4MB 测试失败');
        results.push(r);
        onResult?.(r);
        continue;
      }
      onProgress?.({ index: i, total: nodes.length, name: n.name, phase: '10mb' });
      const stage10 = await downloadStage(
        mixedPort,
        settings.url,
        null,
        THROUGHPUT_STAGE2_BYTES,
        settings.stage2TimeoutMs
      );
      const r = buildResult(n, settings.url, stage4, stage10, stage10.completed ? null : (stage10.error || '10MB 测试失败'));
      results.push(r);
      onResult?.(r);
    }
    return results;
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 1500);
    try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function buildResult(
  node: Node,
  url: string,
  stage4: ThroughputStageResult,
  stage10: ThroughputStageResult | null,
  error: string | null
): ThroughputLatest {
  const passed4 = stage4.completed;
  const passed10 = Boolean(stage10?.completed);
  return {
    nodeId: node.id,
    fingerprint: nodeFingerprint(node),
    timestamp: Date.now(),
    url,
    ok: passed4 && passed10,
    mbps: passed10 && stage10?.mbps != null ? Number(stage10.mbps.toFixed(2)) : null,
    passed4,
    passed10,
    stage4,
    stage10,
    error: passed4 && passed10 ? null : error,
  };
}

let activeThroughputJob: ThroughputJobView | null = null;
let activeSummary: ThroughputSummary | null = null;

function snapshotJob(job: ThroughputJobView): ThroughputJobView {
  return { ...job, recent: job.recent.map((r) => ({ ...r })) };
}

export type ThroughputRunner = (
  nodes: Node[],
  settings: ThroughputSettings,
  onResult?: (r: ThroughputLatest) => void,
  onProgress?: (p: { index: number; total: number; name: string; phase: '4mb' | '10mb' }) => void
) => Promise<ThroughputLatest[]>;

let testRunner: ThroughputRunner | null = null;

export function setThroughputRunnerForTest(fn: ThroughputRunner | null): void {
  testRunner = fn;
}

export function isThroughputBusy(): boolean {
  return Boolean(activeThroughputJob && (activeThroughputJob.status === 'queued' || activeThroughputJob.status === 'running'));
}

export function getThroughputJob(): ThroughputJobView | null {
  return activeThroughputJob ? snapshotJob(activeThroughputJob) : null;
}

export function getThroughputSummary(): ThroughputSummary | null {
  return activeSummary ? { ...activeSummary } : null;
}

export async function getStoredThroughputSummary(storage: KVLike): Promise<ThroughputSummary | null> {
  if (activeSummary) return { ...activeSummary };
  const raw = await storage.get('throughput:summary');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ThroughputSummary;
    if (parsed && typeof parsed.timestamp === 'number') {
      activeSummary = parsed;
      return { ...parsed };
    }
  } catch {
    // ignore
  }
  return null;
}

export function startThroughputJob(
  nodes: Node[],
  storage: KVLike,
  opts?: { settings?: ThroughputSettings; skipped?: number }
): { started: boolean; job: ThroughputJobView } {
  if (isThroughputBusy() && activeThroughputJob) {
    return { started: false, job: snapshotJob(activeThroughputJob) };
  }
  const job: ThroughputJobView = {
    id: `throughput-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    status: 'queued',
    startedAt: Date.now(),
    finishedAt: null,
    total: nodes.length,
    skipped: opts?.skipped ?? 0,
    completed: 0,
    passed4: 0,
    failed4: 0,
    passed10: 0,
    failed10: 0,
    bytesTotal: 0,
    bytes4Total: 0,
    bytes10Total: 0,
    phase: 'queued',
    current: null,
    currentIndex: 0,
    recent: [],
    error: null,
  };
  activeThroughputJob = job;
  logInfo('throughput', '开始吞吐筛选', { jobId: job.id, total: nodes.length, skipped: job.skipped });

  void (async () => {
    job.status = 'running';
    job.phase = '4mb';
    try {
      const settings = opts?.settings ?? await readThroughputSettings(storage);
      logInfo('throughput', '吞吐筛选参数', {
        jobId: job.id,
        timeout4s: Math.round(settings.stage1TimeoutMs / 1000),
        timeout10s: Math.round(settings.stage2TimeoutMs / 1000),
        stage1Bytes: THROUGHPUT_STAGE1_BYTES,
        stage2Bytes: THROUGHPUT_STAGE2_BYTES,
        candidates: nodes.length,
        skipped: job.skipped,
      });
      const runner = testRunner ?? runThroughputProbe;
      const results = await runner(nodes, settings, (r) => {
        const nodeName = nodes.find((n) => nodeFingerprint(n) === r.fingerprint)?.name || r.nodeId;
        if (r.stage4.bytes > 0) {
          job.bytesTotal += r.stage4.bytes;
          job.bytes4Total += r.stage4.bytes;
        }
        if (r.stage10 && r.stage10.bytes > 0) {
          job.bytesTotal += r.stage10.bytes;
          job.bytes10Total += r.stage10.bytes;
        }
        if (r.passed4) job.passed4 += 1;
        else job.failed4 += 1;
        if (r.passed4) {
          if (r.passed10) job.passed10 += 1;
          else job.failed10 += 1;
        }
        const recentItem: ThroughputRecentItem = {
          name: nodeName,
          stage: r.passed4 ? '10mb' : '4mb',
          ok: r.ok,
          mbps: r.mbps,
          bytes: r.stage4.bytes + (r.stage10?.bytes || 0),
          error: r.error,
          timestamp: Date.now(),
        };
        job.recent.unshift(recentItem);
        if (job.recent.length > 30) job.recent.length = 30;
        job.current = nodeName;
        job.completed += 1;
        logInfo('throughput', '节点吞吐结果', {
          jobId: job.id,
          node: nodeName,
          fp: r.fingerprint,
          ok: r.ok,
          passed4: r.passed4,
          passed10: r.passed10,
          mbps: r.mbps,
          bytes4: r.stage4.bytes,
          ms4: r.stage4.totalMs,
          ttfb4: r.stage4.ttfbMs,
          err4: r.stage4.error,
          bytes10: r.stage10?.bytes ?? null,
          ms10: r.stage10?.totalMs ?? null,
          ttfb10: r.stage10?.ttfbMs ?? null,
          err10: r.stage10?.error ?? null,
        });
      }, (p) => {
        job.current = p.name;
        job.currentIndex = p.index;
        job.phase = p.phase;
      });
      job.phase = 'done';

      if (nodes.length > 0 && job.passed4 === 0) {
        logWarn('throughput', '全部候选 4MB 失败，中止且不写淘汰结果', { jobId: job.id, total: nodes.length });
        throw new Error('所有候选节点 4MB 测试均失败，已中止筛选，未写入淘汰结果');
      }
      if (job.passed4 > 0 && job.passed10 === 0) {
        logWarn('throughput', '4MB 有通过但 10MB 全失败，中止且不写淘汰结果', { jobId: job.id, passed4: job.passed4 });
        throw new Error('4MB 通过但 10MB 全部失败，已中止筛选，未写入淘汰结果');
      }

      const ttlSec = Math.ceil(THROUGHPUT_RESULT_TTL_MS * 2 / 1000);
      for (const r of results) {
        await storage.put(KV_KEYS.throughputLatest(r.fingerprint), JSON.stringify(r), { expirationTtl: ttlSec });
      }
      const summary: ThroughputSummary = {
        timestamp: Date.now(),
        total: nodes.length,
        skipped: job.skipped,
        passed4: job.passed4,
        failed4: job.failed4,
        passed10: job.passed10,
        failed10: job.failed10,
        bytesTotal: job.bytesTotal,
        error: null,
      };
      activeSummary = summary;
      await storage.put('throughput:summary', JSON.stringify(summary));
      try { await invalidateSnapshotVersion(storage as never); } catch { /* ignore */ }
      job.status = 'done';
      // v2.55.4：若配置了推送 VPS，后台自动同步本轮结果
      void import('./sync.service')
        .then((m) => m.autoPushIfConfigured(storage as never))
        .catch(() => { /* 日志由 sync 服务记录 */ });
      logInfo('throughput', '吞吐筛选完成', {
        jobId: job.id,
        total: summary.total,
        skipped: summary.skipped,
        passed4: summary.passed4,
        failed4: summary.failed4,
        passed10: summary.passed10,
        failed10: summary.failed10,
        bytesTotal: summary.bytesTotal,
        bytes4: job.bytes4Total,
        bytes10: job.bytes10Total,
        durationMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      });
    } catch (e) {
      job.status = 'error';
      job.error = (e as Error).message;
      logError('throughput', '吞吐筛选中止/失败', { jobId: job.id, error: job.error, completed: job.completed, total: job.total });
    } finally {
      job.finishedAt = Date.now();
      job.current = null;
    }
  })();

  return { started: true, job: snapshotJob(job) };
}

export async function getAllNodeThroughput(storage: KVLike): Promise<ThroughputLatest[]> {
  const out: ThroughputLatest[] = [];
  if (typeof storage.listValues === 'function') {
    const rows = await storage.listValues('throughput:latest:');
    for (const row of rows) {
      try { out.push(JSON.parse(row.value)); } catch { /* ignore */ }
    }
    return out;
  }
  const keys = await storage.list('throughput:latest:');
  for (const k of keys) {
    const raw = await storage.get(k.key);
    if (!raw) continue;
    try { out.push(JSON.parse(raw)); } catch { /* ignore */ }
  }
  return out;
}

export async function getNodeThroughput(fingerprint: string, storage: KVLike): Promise<ThroughputLatest | null> {
  const raw = await storage.get(KV_KEYS.throughputLatest(fingerprint));
  if (!raw) return null;
  try { return JSON.parse(raw) as ThroughputLatest; } catch { return null; }
}

/** 当前有效（7 天内）吞吐不合格节点指纹集合 */
export async function getFailedThroughputFingerprints(
  storage: KVLike,
  now: number = Date.now()
): Promise<Set<string>> {
  const latest = await getAllNodeThroughput(storage);
  const failed = new Set<string>();
  for (const r of latest) {
    if (!r || typeof r.timestamp !== 'number') continue;
    if (now - r.timestamp > THROUGHPUT_RESULT_TTL_MS) continue;
    if (!r.ok) failed.add(r.fingerprint);
  }
  return failed;
}

export interface FreshThroughputState {
  /** 是否存在 7 天内的吞吐结果（任一通过/失败）；false 代表尚未启用/结果已过期 → 输出沿用旧规则 */
  active: boolean;
  passed: Set<string>;
  failed: Set<string>;
}

/** 当前有效（7 天内）吞吐结果集合；passed/failed 互斥，active=有任一结果 */
export async function getFreshThroughputState(
  storage: KVLike,
  now: number = Date.now()
): Promise<FreshThroughputState> {
  const latest = await getAllNodeThroughput(storage);
  const passed = new Set<string>();
  const failed = new Set<string>();
  for (const r of latest) {
    if (!r || typeof r.timestamp !== 'number') continue;
    if (now - r.timestamp > THROUGHPUT_RESULT_TTL_MS) continue;
    if (r.ok) passed.add(r.fingerprint);
    else failed.add(r.fingerprint);
  }
  return { active: passed.size + failed.size > 0, passed, failed };
}

/** 7 天内已通过（ok=true）节点指纹集合；用于下次筛选时跳过，避免重复消耗流量 */
export async function getFreshThroughputPassedFingerprints(
  storage: KVLike,
  now: number = Date.now()
): Promise<Set<string>> {
  const latest = await getAllNodeThroughput(storage);
  const passed = new Set<string>();
  for (const r of latest) {
    if (!r || typeof r.timestamp !== 'number') continue;
    if (now - r.timestamp > THROUGHPUT_RESULT_TTL_MS) continue;
    if (r.ok) passed.add(r.fingerprint);
  }
  return passed;
}

/** 仅测试用：重置正在进行的任务/摘要（避免测试互扰） */
export function resetThroughputStateForTest(): void {
  activeThroughputJob = null;
  activeSummary = null;
  testRunner = null;
}
