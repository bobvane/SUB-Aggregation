/**
 * 实例间测试结果同步（v2.55.4）
 *
 * 目标：家里机器（流量充足）完成连通性/吞吐测速后，把结果推送给 VPS 实例，
 * VPS 只接收与合并结果，不重新下载 4MB/10MB。
 *
 * 配对：设置页「配对哈希」双方填同一个随机字符串；接收端用 X-Sync-Token 校验。
 * 安全：payload 只包含节点 fingerprint、连接参数哈希、测试结果，不包含订阅 URL/密码/uuid。
 * 合并：按 fingerprint + 连接参数哈希匹配本地节点；同类型结果按 timestamp 新覆盖旧。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ProxyAgent } from 'undici';
import { KVStorage, createRepositories, type Repositories } from '@/storage/kv';
import { KV_KEYS } from '@/models/config';
import { nodeFingerprint, type Node } from '@/models/node';
import { getAllNodeHealth, nodeConnectivityHash } from './node-probe.service';
import { getAllNodeThroughput, type ThroughputLatest } from './throughput-probe.service';
import { invalidateSnapshotVersion } from './config-cache.service';
import { logInfo, logWarn, logError } from './app-logger.service';

export const SYNC_PEER_URL_KEY = 'sync_peer_url';
export const SYNC_TOKEN_KEY = 'sync_token';
export const SYNC_AUTO_PUSH_KEY = 'sync_auto_push';
export const SYNC_PAYLOAD_VERSION = 1;
export const SYNC_MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
export const SYNC_HISTORY_KEY = 'sync:history';
export const SYNC_HISTORY_LIMIT = 30;

export interface SyncSettings {
  peerUrl: string;
  token: string;
  autoPush: boolean;
}

export interface SyncHealthItem extends Record<string, unknown> {
  fingerprint: string;
  nodeHash: string;
  timestamp: number;
}

export interface SyncThroughputItem extends ThroughputLatest {
  nodeHash: string;
}

export interface SyncPayload {
  version: number;
  sentAt: number;
  health: SyncHealthItem[];
  throughput: SyncThroughputItem[];
}

export interface SyncHistoryRecord {
  id: string;
  type: 'push' | 'receive';
  timestamp: number;
  ok: boolean;
  endpoint?: string;
  peerUrl?: string;
  nodes?: number;
  sentHealth?: number;
  sentThroughput?: number;
  healthAccepted?: number;
  throughputAccepted?: number;
  stale?: number;
  mismatch?: number;
  unknown?: number;
  durationMs?: number;
  error?: string;
}

export interface SyncMergeResult {
  nodesAccepted: number;
  healthAccepted: number;
  healthStale: number;
  healthHashMismatch: number;
  healthUnknown: number;
  healthInvalid: number;
  throughputAccepted: number;
  throughputStale: number;
  throughputHashMismatch: number;
  throughputUnknown: number;
  throughputInvalid: number;
  receivedAt: number;
}

export interface SyncPushResult {
  ok: boolean;
  endpoint: string;
  sentNodes: number;
  sentHealth: number;
  sentThroughput: number;
  durationMs: number;
  remote: SyncMergeResult | Record<string, unknown> | null;
}

export async function readSyncSettings(storage: { get(key: string): Promise<string | null> }): Promise<SyncSettings> {
  const [url, token, auto] = await Promise.all([
    storage.get(KV_KEYS.setting(SYNC_PEER_URL_KEY)),
    storage.get(KV_KEYS.setting(SYNC_TOKEN_KEY)),
    storage.get(KV_KEYS.setting(SYNC_AUTO_PUSH_KEY)),
  ]);
  return {
    peerUrl: (url || '').trim(),
    token: (token || '').trim(),
    autoPush: auto !== '0',
  };
}

export function generateSyncToken(): string {
  return randomBytes(24).toString('base64url');
}

export function verifySyncToken(incoming: string, stored: string): boolean {
  const a = Buffer.from((incoming || '').trim(), 'utf8');
  const b = Buffer.from((stored || '').trim(), 'utf8');
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 追加一条推送/接收记录（最新在前，最多保留 30 条） */
export async function appendSyncHistory(
  storage: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> },
  record: Omit<SyncHistoryRecord, 'id'>
): Promise<SyncHistoryRecord> {
  let list: SyncHistoryRecord[] = [];
  try {
    const raw = await storage.get(SYNC_HISTORY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.filter((x) => x && typeof x === 'object') as SyncHistoryRecord[];
    }
  } catch { /* ignore corrupted history */ }
  const full: SyncHistoryRecord = { ...record, id: `${record.type}-${record.timestamp}-${randomBytes(4).toString('hex')}` };
  list.unshift(full);
  if (list.length > SYNC_HISTORY_LIMIT) list.length = SYNC_HISTORY_LIMIT;
  await storage.put(SYNC_HISTORY_KEY, JSON.stringify(list));
  return full;
}

/** 读取同步记录；旧版本只有 last_push/last_receive 时自动兼容成一条记录 */
export async function readSyncHistory(storage: { get(key: string): Promise<string | null> }): Promise<SyncHistoryRecord[]> {
  let list: SyncHistoryRecord[] = [];
  try {
    const raw = await storage.get(SYNC_HISTORY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.filter((x) => x && typeof x === 'object') as SyncHistoryRecord[];
    }
  } catch { /* ignore */ }
  if (list.length === 0) {
    const peerRaw = (await storage.get(KV_KEYS.setting(SYNC_PEER_URL_KEY)) || '').trim();
    const pushRaw = await storage.get('sync:last_push');
    const recvRaw = await storage.get('sync:last_receive');
    if (pushRaw) {
      try {
        const p = JSON.parse(pushRaw) as Record<string, unknown>;
        if (p && typeof p.timestamp === 'number') {
          list.push({
            id: `legacy-push-${p.timestamp}`,
            type: 'push',
            timestamp: p.timestamp,
            ok: p.ok !== false,
            endpoint: typeof p.endpoint === 'string' ? p.endpoint : '',
            peerUrl: peerRaw,
            nodes: typeof p.nodes === 'number' ? p.nodes : Math.max(Number(p.sentHealth || 0), Number(p.sentThroughput || 0)),
            sentHealth: Number(p.sentHealth || 0),
            sentThroughput: Number(p.sentThroughput || 0),
            durationMs: Number(p.durationMs || 0),
            error: typeof p.error === 'string' ? p.error : undefined,
          });
        }
      } catch { /* ignore */ }
    }
    if (recvRaw) {
      try {
        const r = JSON.parse(recvRaw) as Record<string, unknown>;
        if (r && typeof r.timestamp === 'number') {
          const stale = Number(r.healthStale || 0) + Number(r.throughputStale || 0);
          const mismatch = Number(r.healthHashMismatch || 0) + Number(r.throughputHashMismatch || 0);
          const unknown = Number(r.healthUnknown || 0) + Number(r.throughputUnknown || 0);
          list.push({
            id: `legacy-receive-${r.timestamp}`,
            type: 'receive',
            timestamp: r.timestamp,
            ok: r.ok !== false,
            nodes: typeof r.nodesAccepted === 'number' ? r.nodesAccepted : (Number(r.healthAccepted || 0) + Number(r.throughputAccepted || 0)),
            healthAccepted: Number(r.healthAccepted || 0),
            throughputAccepted: Number(r.throughputAccepted || 0),
            stale,
            mismatch,
            unknown,
          });
        }
      } catch { /* ignore */ }
    }
    list.sort((a, b) => b.timestamp - a.timestamp);
  }
  return list;
}

/**
 * 把用户填写的 VPS 地址规范化为同步 endpoint。
 * - 完整 http(s) URL 原样使用
 * - 域名无端口 → https://域名
 * - 域名带端口 / IP → http://（非 443 端口）；IP 无端口默认项目端口 20130
 * - 若已经是 .../api/sync/ingest 不重复拼接
 */
export function normalizeSyncEndpoint(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) throw new Error('未填写推送地址');
  if (!/^https?:\/\//i.test(s)) {
    const hostPart = s.split('/')[0];
    const hasPort = /:\d+$/.test(hostPart);
    const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostPart) || /^\[[0-9a-f:]+\]$/i.test(hostPart) || /^\[[0-9a-f:]+\]:\d+$/i.test(hostPart);
    if (isIp) {
      s = hasPort ? `http://${s}` : `http://${s}:20130`;
    } else if (hasPort) {
      s = `http://${s}`;
    } else {
      s = `https://${s}`;
    }
  }
  s = s.replace(/\/+$/, '');
  if (s.endsWith('/api/sync/ingest')) return s;
  return `${s}/api/sync/ingest`;
}

function stripNodeHash(item: unknown): Record<string, unknown> {
  const copy = { ...(item as Record<string, unknown>) };
  delete copy.nodeHash;
  return copy;
}

async function buildNodeHashMap(repos: Repositories): Promise<Map<string, { hash: string; node: Node }>> {
  const nodes = (await repos.nodes.getAll(true)).filter((n) => !n.removed_at);
  const map = new Map<string, { hash: string; node: Node }>();
  for (const n of nodes) {
    const fp = nodeFingerprint(n);
    if (!map.has(fp)) map.set(fp, { hash: nodeConnectivityHash(n), node: n });
  }
  return map;
}

export async function buildSyncPayload(
  storage: KVStorage,
  repos: Repositories = createRepositories(storage)
): Promise<SyncPayload> {
  const nodeMap = await buildNodeHashMap(repos);
  const healthList = await getAllNodeHealth(storage as never);
  const health: SyncHealthItem[] = [];
  for (const h of healthList) {
    const local = nodeMap.get(h.fingerprint);
    if (!local) continue;
    health.push({ ...(h as unknown as Record<string, unknown>), nodeHash: local.hash } as unknown as SyncHealthItem);
  }
  const throughputList = await getAllNodeThroughput(storage);
  const throughput: SyncThroughputItem[] = [];
  for (const t of throughputList) {
    const local = nodeMap.get(t.fingerprint);
    if (!local) continue;
    throughput.push({ ...t, nodeHash: local.hash });
  }
  return {
    version: SYNC_PAYLOAD_VERSION,
    sentAt: Date.now(),
    health,
    throughput,
  };
}

function parseTs(raw: string | null): number {
  if (!raw) return 0;
  try {
    const v = JSON.parse(raw) as { timestamp?: unknown };
    return typeof v.timestamp === 'number' && Number.isFinite(v.timestamp) ? v.timestamp : 0;
  } catch {
    return 0;
  }
}

function isValidHealth(item: unknown): item is SyncHealthItem {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  return typeof r.fingerprint === 'string' && r.fingerprint.length > 0
    && typeof r.nodeHash === 'string' && r.nodeHash.length > 0
    && typeof r.timestamp === 'number' && Number.isFinite(r.timestamp)
    && typeof r.status === 'string';
}

function isValidThroughput(item: unknown): item is SyncThroughputItem {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  return typeof r.fingerprint === 'string' && r.fingerprint.length > 0
    && typeof r.nodeHash === 'string' && r.nodeHash.length > 0
    && typeof r.timestamp === 'number' && Number.isFinite(r.timestamp)
    && typeof r.ok === 'boolean'
    && typeof r.passed4 === 'boolean'
    && typeof r.passed10 === 'boolean'
    && r.stage4 !== null && typeof r.stage4 === 'object';
}

/** 接收端合并：只接受配对节点（fingerprint + 连接哈希一致）且 timestamp 更新的结果 */
export async function mergeSyncPayload(
  storage: KVStorage,
  payload: unknown,
  opts?: { repos?: Repositories }
): Promise<SyncMergeResult> {
  const result: SyncMergeResult = {
    nodesAccepted: 0,
    healthAccepted: 0,
    healthStale: 0,
    healthHashMismatch: 0,
    healthUnknown: 0,
    healthInvalid: 0,
    throughputAccepted: 0,
    throughputStale: 0,
    throughputHashMismatch: 0,
    throughputUnknown: 0,
    throughputInvalid: 0,
    receivedAt: Date.now(),
  };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('同步数据格式非法');
  }
  const p = payload as Partial<SyncPayload>;
  if (p.version !== SYNC_PAYLOAD_VERSION) throw new Error(`不支持的同步版本: ${String(p.version)}`);
  const healthItems = Array.isArray(p.health) ? p.health : [];
  const throughputItems = Array.isArray(p.throughput) ? p.throughput : [];
  if (healthItems.length > 5000 || throughputItems.length > 5000) throw new Error('同步数据条目过多');

  const repos = opts?.repos ?? createRepositories(storage);
  const nodeMap = await buildNodeHashMap(repos);
  const acceptedFps = new Set<string>();
  let changed = false;

  for (const raw of healthItems) {
    if (!isValidHealth(raw)) { result.healthInvalid++; continue; }
    const local = nodeMap.get(raw.fingerprint);
    if (!local) { result.healthUnknown++; continue; }
    if (local.hash !== raw.nodeHash) { result.healthHashMismatch++; continue; }
    const key = KV_KEYS.healthLatest(raw.fingerprint);
    const existingTs = parseTs(await storage.get(key));
    if (existingTs >= raw.timestamp) { result.healthStale++; continue; }
    await storage.put(key, JSON.stringify(stripNodeHash(raw)));
    result.healthAccepted++;
    acceptedFps.add(raw.fingerprint);
    changed = true;
  }

  for (const raw of throughputItems) {
    if (!isValidThroughput(raw)) { result.throughputInvalid++; continue; }
    const local = nodeMap.get(raw.fingerprint);
    if (!local) { result.throughputUnknown++; continue; }
    if (local.hash !== raw.nodeHash) { result.throughputHashMismatch++; continue; }
    const key = KV_KEYS.throughputLatest(raw.fingerprint);
    const existingTs = parseTs(await storage.get(key));
    if (existingTs >= raw.timestamp) { result.throughputStale++; continue; }
    await storage.put(key, JSON.stringify(stripNodeHash(raw)));
    result.throughputAccepted++;
    acceptedFps.add(raw.fingerprint);
    changed = true;
  }

  result.nodesAccepted = acceptedFps.size;
  if (changed) {
    try { await invalidateSnapshotVersion(storage); } catch { /* ignore */ }
  }
  await storage.put('sync:last_receive', JSON.stringify({ timestamp: result.receivedAt, ok: true, ...result }));
  try {
    await appendSyncHistory(storage, {
      type: 'receive',
      timestamp: result.receivedAt,
      ok: true,
      nodes: result.nodesAccepted,
      healthAccepted: result.healthAccepted,
      throughputAccepted: result.throughputAccepted,
      stale: result.healthStale + result.throughputStale,
      mismatch: result.healthHashMismatch + result.throughputHashMismatch,
      unknown: result.healthUnknown + result.throughputUnknown,
    });
  } catch (e) {
    logWarn('sync', '写入接收历史失败', { error: (e as Error).message });
  }
  logInfo('sync', '接收同步结果', {
    healthAccepted: result.healthAccepted,
    healthStale: result.healthStale,
    healthUnknown: result.healthUnknown,
    healthHashMismatch: result.healthHashMismatch,
    throughputAccepted: result.throughputAccepted,
    throughputStale: result.throughputStale,
    throughputUnknown: result.throughputUnknown,
    throughputHashMismatch: result.throughputHashMismatch,
    changed,
  });
  return result;
}

async function postJson(
  endpoint: string,
  token: string,
  body: string,
  fetcher: typeof fetch,
  dispatcher?: unknown
): Promise<Response> {
  const init: Record<string, unknown> = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sync-Token': token },
    body,
    signal: AbortSignal.timeout(30000),
  };
  if (dispatcher) init.dispatcher = dispatcher;
  return fetcher(endpoint, init as unknown as RequestInit);
}

export async function pushSyncResults(
  storage: KVStorage,
  opts?: { repos?: Repositories; fetcher?: typeof fetch }
): Promise<SyncPushResult> {
  const settings = await readSyncSettings(storage);
  if (!settings.peerUrl) throw new Error('未填写推送地址（VPS 域名或 IP）');
  if (!settings.token) throw new Error('未填写配对哈希');
  let endpoint = '';
  const repos = opts?.repos ?? createRepositories(storage);
  const fetcher = opts?.fetcher ?? (globalThis.fetch.bind(globalThis) as typeof fetch);
  const startedAt = Date.now();
  try {
    endpoint = normalizeSyncEndpoint(settings.peerUrl);
    const payload = await buildSyncPayload(storage, repos);
    const body = JSON.stringify(payload);
    let res: Response;
    try {
      res = await postJson(endpoint, settings.token, body, fetcher);
    } catch (directErr) {
      // 直连失败时尝试设置里的代理地址（不写死目标策略）
      const proxyRaw = await storage.get(KV_KEYS.setting('proxy_url'));
      const proxyUrl = (proxyRaw || '').trim();
      if (!proxyUrl || !/^https?:\/\//i.test(proxyUrl)) throw directErr;
      const agent = new ProxyAgent(proxyUrl);
      try {
        res = await postJson(endpoint, settings.token, body, fetcher, agent);
      } finally {
        try { await agent.close(); } catch { /* ignore */ }
      }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`对端返回 HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
    }
    const json = await res.json().catch(() => null) as { success?: boolean; data?: unknown; error?: { message?: string } } | null;
    if (!json || json.success === false) {
      throw new Error(json?.error?.message || '对端返回格式异常');
    }
    const durationMs = Date.now() - startedAt;
    const sentNodes = new Set<string>([
      ...payload.health.map((h) => h.fingerprint),
      ...payload.throughput.map((t) => t.fingerprint),
    ]).size;
    const result: SyncPushResult = {
      ok: true,
      endpoint,
      sentNodes,
      sentHealth: payload.health.length,
      sentThroughput: payload.throughput.length,
      durationMs,
      remote: (json.data as SyncMergeResult) ?? null,
    };
    const status = {
      timestamp: Date.now(),
      ok: true,
      endpoint,
      peerUrl: settings.peerUrl,
      nodes: sentNodes,
      sentHealth: result.sentHealth,
      sentThroughput: result.sentThroughput,
      durationMs,
      remote: result.remote,
    };
    await storage.put('sync:last_push', JSON.stringify(status));
    try {
      await appendSyncHistory(storage, {
        type: 'push',
        timestamp: status.timestamp,
        ok: true,
        endpoint,
        peerUrl: settings.peerUrl,
        nodes: sentNodes,
        sentHealth: result.sentHealth,
        sentThroughput: result.sentThroughput,
        durationMs,
      });
    } catch (e) {
      logWarn('sync', '写入推送历史失败', { error: (e as Error).message });
    }
    logInfo('sync', '推送同步结果成功', {
      endpoint,
      sentHealth: result.sentHealth,
      sentThroughput: result.sentThroughput,
      durationMs,
      remote: result.remote,
    });
    return result;
  } catch (e) {
    const msg = (e as Error).message || '同步失败';
    const ts = Date.now();
    const status = { timestamp: ts, ok: false, error: msg, endpoint, peerUrl: settings.peerUrl };
    try { await storage.put('sync:last_push', JSON.stringify(status)); } catch { /* ignore */ }
    try {
      await appendSyncHistory(storage, { type: 'push', timestamp: ts, ok: false, endpoint, peerUrl: settings.peerUrl, error: msg });
    } catch { /* ignore */ }
    logError('sync', '推送同步结果失败', { endpoint, error: msg });
    throw e;
  }
}

/** 测速/吞吐完成后调用：只有配置了地址+哈希且开启自动推送才执行，失败只记日志不影响主流程 */
export async function autoPushIfConfigured(storage: KVStorage | { get: (k: string) => Promise<string | null> }): Promise<void> {
  try {
    const settings = await readSyncSettings(storage);
    if (!settings.peerUrl || !settings.token || !settings.autoPush) return;
    await pushSyncResults(storage as KVStorage);
  } catch (e) {
    logWarn('sync', '自动推送失败（不影响本地任务）', { error: (e as Error).message });
  }
}

export function computeSyncBodyHash(body: string): string {
  return createHash('sha256').update(body).digest('hex').slice(0, 12);
}
