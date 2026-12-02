/**
 * 链式实验（v2.51.6，独立模块）
 *
 * 目标：把「WARP 实验」的 MASQUE 入口与「家宽实验」的 OpenVPN 出口组合成
 * `dialer-proxy` 链式节点，生成一份可导入 mihomo 的完整配置，并支持
 * 从部署机发起端到端连通性测试。
 *
 * 隔离约定：
 *   - 只读 warp_lab:* / home_lab:*；
 *   - 只写 chain_lab:last_test；
 *   - 不写 nodes:* / health:* / settings:*，不进入项目输出配置。
 *
 * 组合口径（v1）：
 *   - 页面选择一个 WARP 入口；
 *   - 勾选 N 个家宽出口；
 *   - 生成 N 条链，共用同一个 WARP 入口（只建立一条 MASQUE 隧道）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { FetchFn } from '@/engine/http-client';
import type { KVStorage } from '@/storage/kv';
import {
  loadHomeLabOpenVpnProxies,
  readHomeLabNodes,
  type HomeLabNode,
} from '@/services/home-lab.service';
import { buildLabMihomoConfig } from '@/services/lab-mihomo.service';
import { readWarpLabNodes, type WarpLabNode } from '@/services/warp-lab.service';

export const CHAIN_LAB_LAST_TEST_KEY = 'chain_lab:last_test';
export const CHAIN_LAB_LAST_ENTRY_KEY = 'chain_lab:last_entry_test';
export const CHAIN_LAB_LAST_EXIT_KEY = 'chain_lab:last_exit_test';
/** 最近一次生成的链式节点列表（不含整份 yaml，只保留每条链的 yaml） */
export const CHAIN_LAB_LAST_CONFIG_KEY = 'chain_lab:last_config';
/** 单次最多生成多少条链（防止 300 个家宽中继 × 1 个入口撑爆配置） */
export const CHAIN_LAB_MAX_CHAINS = 60;
/** 单次最多测试多少条链（OpenVPN 握手慢，避免一次跑太久） */
export const CHAIN_LAB_MAX_TEST = 20;

export interface ChainLabWarpMeta {
  id: string;
  name: string;
  transport: 'h2' | 'h3';
  server: string;
  port: number;
  sni: string;
}

export interface ChainLabChainMeta {
  name: string;
  homeId: string;
  countryShort: string;
  /** 单条链可复制配置：WARP 入口 + 该链 OpenVPN */
  yaml?: string;
}

export interface ChainLabCountry {
  code: string;
  count: number;
}

export interface ChainLabConfigResult {
  yaml: string;
  warp: ChainLabWarpMeta;
  chains: ChainLabChainMeta[];
  countries: ChainLabCountry[];
  total: number;
  included: number;
  skipped: number;
  tlsAuth: number;
  tlsCrypt: number;
}

export interface ChainLabWarpScanLite {
  sni?: string;
  results: Array<{
    server: string;
    port: number;
    transport: string;
    status: string;
    latency: number | null;
  }>;
}

export interface ChainLabLastConfig {
  warp: ChainLabWarpMeta;
  chains: ChainLabChainMeta[];
  countries: ChainLabCountry[];
  total: number;
  included: number;
  skipped: number;
  tlsAuth: number;
  tlsCrypt: number;
}

export interface ChainLabStatus {
  warpNodes: ChainLabWarpMeta[];
  homeNodes: HomeLabNode[];
  lastTest: ChainTestJobPublic | null;
  lastEntryTest: ChainTestJobPublic | null;
  lastExitTest: ChainTestJobPublic | null;
  lastConfig: ChainLabLastConfig | null;
  /** WARP 实验页最近一次扫描结果；链式页入口 ms 可直接复用 */
  lastWarpScan: ChainLabWarpScanLite | null;
  defaults: {
    maxChains: number;
    maxTest: number;
  };
}

export function toChainWarpMeta(node: WarpLabNode): ChainLabWarpMeta {
  return {
    id: node.id,
    name: node.name,
    transport: node.transport,
    server: node.server,
    port: node.port,
    sni: node.sni,
  };
}

async function readTest(kv: KVStorage, key: string): Promise<ChainTestJobPublic | null> {
  try {
    const raw = await kv.get(key);
    return raw ? (JSON.parse(raw) as ChainTestJobPublic) : null;
  } catch {
    return null;
  }
}

async function readWarpScanLite(kv: KVStorage): Promise<ChainLabWarpScanLite | null> {
  try {
    const raw = await kv.get('warp_lab:last_scan');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { results?: unknown; sni?: unknown };
    return {
      sni: typeof parsed.sni === 'string' ? parsed.sni : undefined,
      results: Array.isArray(parsed.results) ? (parsed.results as ChainLabWarpScanLite['results']) : [],
    };
  } catch {
    return null;
  }
}

async function readLastConfig(kv: KVStorage): Promise<ChainLabLastConfig | null> {
  try {
    const raw = await kv.get(CHAIN_LAB_LAST_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ChainLabLastConfig;
    return parsed && Array.isArray(parsed.chains) ? parsed : null;
  } catch {
    return null;
  }
}

export async function readChainLabStatus(kv: KVStorage): Promise<ChainLabStatus> {
  const [warpNodes, homeNodes, lastTest, lastEntryTest, lastExitTest, lastConfig, lastWarpScan] =
    await Promise.all([
      readWarpLabNodes(kv),
      readHomeLabNodes(kv),
      readTest(kv, CHAIN_LAB_LAST_TEST_KEY),
      readTest(kv, CHAIN_LAB_LAST_ENTRY_KEY),
      readTest(kv, CHAIN_LAB_LAST_EXIT_KEY),
      readLastConfig(kv),
      readWarpScanLite(kv),
    ]);
  return {
    warpNodes: warpNodes.map(toChainWarpMeta),
    homeNodes,
    lastTest,
    lastEntryTest,
    lastExitTest,
    lastConfig,
    lastWarpScan,
    defaults: { maxChains: CHAIN_LAB_MAX_CHAINS, maxTest: CHAIN_LAB_MAX_TEST },
  };
}

/** 单测一个 WARP 入口：只有这一个 MASQUE 节点 */
export function buildWarpEntryTestConfig(node: WarpLabNode): LabTestConfigInput {
  return {
    yaml: buildLabMihomoConfig([parseWarpProxy(node)]),
    warpName: node.name,
    chains: [{ name: node.name, countryShort: 'WARP', id: node.id }],
  };
}

/** 测试全部 WARP 入口：用于下拉框显示每个入口的 ms 并排序 */
export function buildWarpEntriesTestConfig(nodes: WarpLabNode[]): LabTestConfigInput {
  return {
    yaml: buildLabMihomoConfig(nodes.map(parseWarpProxy)),
    warpName: 'WARP 入口',
    chains: nodes.map((n) => ({ name: n.name, countryShort: 'WARP', id: n.id })),
  };
}

/** 单测选中的家宽出口：只有 OpenVPN 节点，不带 WARP 入口 */
export async function buildHomeExitTestConfig(
  kv: KVStorage,
  sourceFetch: FetchFn,
  homeIds: string[]
): Promise<LabTestConfigInput & { total: number; skipped: number }> {
  const batch = await loadHomeLabOpenVpnProxies(kv, sourceFetch, homeIds, {
    namePrefix: 'Exit',
  });
  return {
    yaml: buildLabMihomoConfig(batch.entries.map((e) => e.proxy)),
    warpName: '家宽出口',
    chains: batch.entries.map((e) => ({
      name: String(e.proxy.name),
      countryShort: e.countryShort,
      id: e.id,
    })),
    total: batch.total,
    skipped: batch.skipped,
  };
}

/**
 * 生成链式配置。
 * 入口：一个 WARP MASQUE 节点；出口：选中的家宽 VPN Gate 中继。
 */
export async function buildChainLabConfig(
  kv: KVStorage,
  sourceFetch: FetchFn,
  warpId: string,
  homeIds: string[]
): Promise<ChainLabConfigResult> {
  const warpNodes = await readWarpLabNodes(kv);
  const warpNode = warpNodes.find((n) => n.id === warpId);
  if (!warpNode) throw new Error('WARP 入口不存在，请先在 WARP 实验生成节点');

  const warpProxy = parseWarpProxy(warpNode);
  const dedupedHomeIds = [...new Set(homeIds.filter((id) => typeof id === 'string' && id))];
  if (dedupedHomeIds.length === 0) throw new Error('请选择至少一个家宽出口');

  const batch = await loadHomeLabOpenVpnProxies(kv, sourceFetch, dedupedHomeIds, {
    namePrefix: 'Chain',
    dialerProxy: warpNode.name,
    // OpenVPN 套在 MASQUE(MTU 1280) 里，给内层留出余量，减少分片/黑洞。
    mtu: 1200,
  });
  if (batch.entries.length > CHAIN_LAB_MAX_CHAINS) {
    throw new Error(`一次最多生成 ${CHAIN_LAB_MAX_CHAINS} 条链，请减少选中的中继`);
  }

  const proxies: Record<string, unknown>[] = [warpProxy];
  const chains: ChainLabChainMeta[] = [];
  const counts = new Map<string, number>();
  for (const entry of batch.entries) {
    const proxy = entry.proxy;
    const name = String(proxy.name);
    proxies.push(proxy);
    chains.push({
      name,
      homeId: entry.id,
      countryShort: entry.countryShort,
      yaml: stringify(
        { proxies: [warpProxy, proxy] },
        { indent: 2, lineWidth: 0, aliasDuplicateObjects: false }
      ),
    });
    counts.set(entry.countryShort, (counts.get(entry.countryShort) ?? 0) + 1);
  }

  const chainNames = chains.map((c) => c.name);
  const countries = [...counts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => a.code.localeCompare(b.code));

  return {
    // 与 WARP / 家宽实验共用主输出配置模板；只把链式节点放进可选出口组，
    // WARP 入口只作为 dialer-proxy，不能进 AUTO 或手动切换。
    yaml: buildLabMihomoConfig(proxies, { selectableNames: chainNames }),
    warp: toChainWarpMeta(warpNode),
    chains,
    countries,
    total: batch.total,
    included: chains.length,
    skipped: batch.skipped,
    tlsAuth: batch.tlsAuth,
    tlsCrypt: batch.tlsCrypt,
  };
}

function parseWarpProxy(node: WarpLabNode): Record<string, unknown> {
  try {
    const parsed = parse(node.yaml);
    const proxy = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!proxy || typeof proxy !== 'object') throw new Error('empty');
    const obj = proxy as Record<string, unknown>;
    if (obj.type !== 'masque') throw new Error('type');
    return obj;
  } catch {
    throw new Error(`WARP 节点 ${node.name} 的 YAML 无法解析，请重新生成`);
  }
}

// ============ 实验层测试任务（入口 / 出口 / 组合共用） ============

export type ChainTestState = 'running' | 'success' | 'failed' | 'cancelled';
export type ChainTestStatus = 'alive' | 'failed' | 'unknown';
/** 测的是哪一层：WARP 入口 / 家宽出口 / 最终组合 */
export type LabTestKind = 'warp' | 'home' | 'chain';

export interface ChainTestResult {
  name: string;
  countryShort: string;
  /** 家宽节点 id；用于把出口测试结果回写 home_lab:nodes */
  id?: string;
  kind?: LabTestKind;
  status: ChainTestStatus;
  latency: number | null;
  error: string | null;
  attempts: number;
}

export interface ChainTestJobPublic {
  id: string;
  kind: LabTestKind;
  state: ChainTestState;
  total: number;
  processed: number;
  alive: number;
  failed: number;
  unknown: number;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  warpName: string;
  results: ChainTestResult[];
}

interface LabTestChain {
  name: string;
  countryShort: string;
  id?: string;
}

interface ChainTestJob extends ChainTestJobPublic {
  configYaml: string;
  chains: LabTestChain[];
  timeoutMs: number;
  cancelRequested: boolean;
}

export interface ChainTestRunnerContext {
  kind: LabTestKind;
  timeoutMs: number;
  shouldStop: () => boolean;
  onResult: (result: ChainTestResult) => void;
}

export type ChainTestRunner = (
  configYaml: string,
  chains: LabTestChain[],
  ctx: ChainTestRunnerContext
) => Promise<{ coreOk: boolean; error: string | null }>;

export interface ChainTestHooks {
  onFinish?: (job: ChainTestJobPublic) => void | Promise<void>;
}

export interface LabTestConfigInput {
  yaml: string;
  warpName?: string;
  warp?: { name: string };
  chains: Array<{ name: string; countryShort: string; id?: string; homeId?: string }>;
}

export interface LabTestOptions {
  kind?: LabTestKind;
  timeoutMs?: number;
}

const jobs = new Map<string, ChainTestJob>();
let activeJobId: string | null = null;
let activeChild: ChildProcess | null = null;
let testRunner: ChainTestRunner | null = null;

function publicJob(job: ChainTestJob): ChainTestJobPublic {
  return {
    id: job.id,
    kind: job.kind,
    state: job.state,
    total: job.total,
    processed: job.processed,
    alive: job.alive,
    failed: job.failed,
    unknown: job.unknown,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    warpName: job.warpName,
    results: job.results,
  };
}

/**
 * 启动实验层测试任务（WARP 入口 / 家宽出口 / 链式组合共用）。
 * 配置由调用方先构建好，避免在任务里再拉一次 .ovpn。
 */
export function startChainTest(
  config: LabTestConfigInput,
  hooks: ChainTestHooks = {},
  options: LabTestOptions = {}
): ChainTestJobPublic {
  const current = activeJobId ? jobs.get(activeJobId) : undefined;
  if (current && current.state === 'running') {
    throw new Error('已有实验测试任务在运行，请等待完成或取消');
  }
  if (config.chains.length === 0) throw new Error('没有可测试的节点');
  if (config.chains.length > CHAIN_LAB_MAX_TEST) {
    throw new Error(`一次最多测试 ${CHAIN_LAB_MAX_TEST} 个节点，请减少选中数量`);
  }
  const kind = options.kind ?? 'chain';
  const timeoutMs = options.timeoutMs ?? CHAIN_TEST_TIMEOUT_MS;
  const warpName = config.warpName ?? config.warp?.name ?? '实验节点';
  const chains: LabTestChain[] = config.chains.map((c) => ({
    name: c.name,
    countryShort: c.countryShort,
    id: c.id ?? c.homeId,
  }));
  const job: ChainTestJob = {
    id: randomId(),
    kind,
    state: 'running',
    total: chains.length,
    processed: 0,
    alive: 0,
    failed: 0,
    unknown: 0,
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    warpName,
    results: [],
    configYaml: config.yaml,
    chains,
    timeoutMs,
    cancelRequested: false,
  };
  jobs.set(job.id, job);
  activeJobId = job.id;
  void runJob(job, hooks);
  return publicJob(job);
}

/** 单条测试时把新结果合并进旧结果，避免服务端只剩最后一次测试记录 */
export function mergeChainTestJob(
  previous: ChainTestJobPublic | null,
  next: ChainTestJobPublic
): ChainTestJobPublic {
  const byName = new Map<string, ChainTestResult>();
  for (const r of previous?.results || []) byName.set(r.name, r);
  for (const r of next.results || []) byName.set(r.name, r);
  const results = [...byName.values()];
  return {
    ...next,
    results,
    total: results.length,
    processed: results.length,
    alive: results.filter((r) => r.status === 'alive').length,
    failed: results.filter((r) => r.status === 'failed').length,
    unknown: results.filter((r) => r.status === 'unknown').length,
  };
}

export function getChainTestJob(id: string): ChainTestJobPublic | null {
  const job = jobs.get(id);
  return job ? publicJob(job) : null;
}

export function cancelChainTestJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job || job.state !== 'running') return false;
  job.cancelRequested = true;
  stopActiveCore();
  return true;
}

async function runJob(job: ChainTestJob, hooks: ChainTestHooks): Promise<void> {
  const runner = testRunner ?? runWithCore;
  try {
    const out = await runner(job.configYaml, job.chains, {
      kind: job.kind,
      timeoutMs: job.timeoutMs,
      shouldStop: () => job.cancelRequested,
      onResult: (result) => {
        job.results.push(result);
        job.processed = job.results.length;
        if (result.status === 'alive') job.alive++;
        else if (result.status === 'failed') job.failed++;
        else job.unknown++;
      },
    });
    if (job.cancelRequested) job.state = 'cancelled';
    else if (!out.coreOk) {
      job.state = 'failed';
      job.error = out.error ?? '测速核心不可用';
    } else job.state = 'success';
  } catch (e) {
    job.state = 'failed';
    job.error = (e as Error).message;
  } finally {
    job.finishedAt = Date.now();
    if (activeJobId === job.id) activeJobId = null;
    try {
      await hooks.onFinish?.(publicJob(job));
    } catch {
      // 持久化失败不影响任务结果
    }
  }
}

function randomId(): string {
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

// ===== 真实执行：一个 mihomo 核心 + 链式代理 =====

/**
 * mihomo 的 /proxies/:name/delay 把 timeout 按 int16 解析（最大 32767），
 * 传 35000/60000 会直接返回 400 "Body invalid"——这是链式测试全失败的真实原因。
 * 单次固定 30 秒，最多重试 2 次，总时间仍可覆盖约 60 秒的双层握手。
 */
export const CHAIN_TEST_TIMEOUT_MS = 30000;
export const CHAIN_TEST_CONCURRENCY = 2;
export const CHAIN_TEST_ATTEMPTS = 2;
export const CHAIN_TEST_URL = 'http://www.gstatic.com/generate_204';

function resolveCorePath(): string | null {
  const candidates = [process.env.CORE_PATH, '/data/core/mihomo', '/app/core/mihomo'].filter(
    (p): p is string => typeof p === 'string' && p.length > 0
  );
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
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
      const res = await fetch(`http://127.0.0.1:${port}/version`, {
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

async function testOne(
  port: number,
  secret: string,
  name: string,
  timeoutMs: number
): Promise<{ latency: number | null; error: string | null }> {
  // mihomo API 的 timeout 按 int16 解析：>32767 会返回 Body invalid。
  const safeTimeout = Math.max(1000, Math.min(32767, Math.floor(timeoutMs)));
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/proxies/${encodeURIComponent(name)}/delay?url=${encodeURIComponent(CHAIN_TEST_URL)}&timeout=${safeTimeout}`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(safeTimeout + 3000),
      }
    );
    const data = (await res.json().catch(() => ({}))) as { delay?: unknown; message?: unknown };
    if (res.ok && typeof data.delay === 'number' && Number.isFinite(data.delay) && data.delay > 0) {
      return { latency: Math.round(data.delay), error: null };
    }
    return {
      latency: null,
      error: typeof data.message === 'string' ? data.message : `HTTP ${res.status}`,
    };
  } catch (e) {
    return { latency: null, error: (e as Error).message };
  }
}

function stopActiveCore(): void {
  const child = activeChild;
  if (!child) return;
  activeChild = null;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 1500);
}

async function runWithCore(
  configYaml: string,
  chains: LabTestChain[],
  ctx: ChainTestRunnerContext
): Promise<{ coreOk: boolean; error: string | null }> {
  const corePath = resolveCorePath();
  if (!corePath) {
    const error = '测速核心未安装（缺少 mihomo 二进制）';
    for (const c of chains) {
      ctx.onResult({
        name: c.name,
        countryShort: c.countryShort,
        id: c.id,
        kind: ctx.kind,
        status: 'unknown',
        latency: null,
        error,
        attempts: 0,
      });
    }
    return { coreOk: false, error };
  }

  let home = '';
  let child: ChildProcess | null = null;
  try {
    const controllerPort = await getFreePort();
    const mixedPort = await getFreePort();
    const secret = Math.random().toString(16).slice(2) + Date.now().toString(16);
    home = join(
      tmpdir(),
      `mihomo-chain-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    mkdirSync(home, { recursive: true });
    const configPath = join(home, 'config.yaml');
    // 用生成的配置做基础，只替换控制端口/日志级别，保持代理定义完全一致。
    const parsed = parse(configYaml) as Record<string, unknown>;
    parsed['mixed-port'] = mixedPort;
    parsed['external-controller'] = `127.0.0.1:${controllerPort}`;
    parsed.secret = secret;
    parsed['log-level'] = 'error';
    // 临时测速核心只需要代理定义：禁用 TUN / sniffer / 复杂 DNS，
    // 避免与部署机已有 Clash/TUN/53 端口冲突，也避免启动阶段经代理解析 DNS。
    parsed.tun = { enable: false };
    parsed.sniffer = { enable: false };
    parsed.dns = {
      enable: true,
      ipv6: false,
      'enhanced-mode': 'redir-host',
      nameserver: ['223.5.5.5', '119.29.29.29'],
      listen: '',
    };
    writeFileSync(
      configPath,
      stringify(parsed, { indent: 2, lineWidth: 0, aliasDuplicateObjects: false }),
      'utf8'
    );

    child = spawn(corePath, ['-f', configPath, '-d', home], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChild = child;
    let stderr = '';
    let stdout = '';
    child.stderr?.on('data', (d) => {
      stderr += String(d);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.stdout?.on('data', (d) => {
      stdout += String(d);
      if (stdout.length > 4000) stdout = stdout.slice(-4000);
    });
    let exited = false;
    child.once('exit', () => {
      exited = true;
    });

    const ready = await waitForController(controllerPort, secret, 10000);
    if (!ready || exited) {
      const error = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n') || '测速核心启动失败';
      for (const c of chains) {
        ctx.onResult({
          name: c.name,
          countryShort: c.countryShort,
          id: c.id,
          kind: ctx.kind,
          status: 'unknown',
          latency: null,
          error,
          attempts: 0,
        });
      }
      return { coreOk: false, error };
    }

    let index = 0;
    const worker = async () => {
      while (!ctx.shouldStop()) {
        const i = index++;
        if (i >= chains.length) return;
        const chain = chains[i];
        let latency: number | null = null;
        let error: string | null = null;
        let attempts = 0;
        for (let attempt = 0; attempt < CHAIN_TEST_ATTEMPTS; attempt++) {
          if (ctx.shouldStop()) return;
          attempts++;
          const r = await testOne(controllerPort, secret, chain.name, ctx.timeoutMs);
          if (r.latency !== null) {
            latency = r.latency;
            error = null;
            break;
          }
          error = r.error;
        }
        if (ctx.shouldStop()) return;
        ctx.onResult({
          name: chain.name,
          countryShort: chain.countryShort,
          id: chain.id,
          kind: ctx.kind,
          status: latency !== null ? 'alive' : 'failed',
          latency,
          error,
          attempts,
        });
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(CHAIN_TEST_CONCURRENCY, chains.length) }, () => worker())
    );
    return { coreOk: true, error: null };
  } catch (e) {
    const error = (e as Error).message;
    for (const c of chains) {
      ctx.onResult({
        name: c.name,
        countryShort: c.countryShort,
        id: c.id,
        kind: ctx.kind,
        status: 'unknown',
        latency: null,
        error,
        attempts: 0,
      });
    }
    return { coreOk: false, error };
  } finally {
    if (activeChild === child) activeChild = null;
    // 等上一个核心真正退出后再允许下一次测试，避免连续测试时新核心启动失败。
    await stopChildAndWait(child);
    if (home) {
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

async function stopChildAndWait(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish();
    }, 2000);
  });
}

// ===== 测试注入点 =====

export function setChainTestRunnerForTest(fn: ChainTestRunner | null): void {
  testRunner = fn;
}

export function resetChainTestStateForTest(): void {
  jobs.clear();
  activeJobId = null;
  testRunner = null;
  stopActiveCore();
}

export async function waitForChainTestJob(
  id: string,
  timeoutMs = 3000
): Promise<ChainTestJobPublic | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = getChainTestJob(id);
    if (job && job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  return getChainTestJob(id);
}
