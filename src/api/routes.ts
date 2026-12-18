/**
 * API 路由
 * TASK 2.4 - API Router
 * 07_API_SPECIFICATION.md：所有端点 /api 前缀，统一响应格式
 */

import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { Repositories, KVStorage } from '@/storage/kv';
import { AuthService } from '@/services/auth.service';
import {
  createSessionCookie,
  createClearCookie,
} from '@/services/auth.service';
import { SubscriptionService } from '@/services/subscription.service';
import { ConfigService } from '@/services/config.service';
import { requireAuth, errorHandler, readBody, AppError, ERRORS, getToken } from './middleware';
import { rateLimit, createKvRateLimit } from './rate-limit';
import { nodeToLink, readDropLatencyMs, droppedFingerprintsFromHealth } from '@/services/config.service';
import { summarizeSubscriptionHealth } from '@/services/subscription-health';
import { nodeFingerprint } from '@/models/node';
import { deduplicateNodes } from '@/parser';
import { COUNTRIES, countryFlag } from '@/data/country-codes';
import { prewarmIpGeo, emptyGeoRequestStats, geoLookupServers, type PrewarmResult } from '@/services/ip-geo.service';
import { loadSubUpdateSchedule, isValidTimeZone, SUB_UPDATE_SCHEDULE_KEYS } from '@/services/sub-update-schedule';
import { APP_META, isNewerVersion } from '@/meta';
import { createCatalogSyncService, CatalogSyncService } from '@/services/catalog-sync.service';
import { RuleCatalogMeta } from '@/models/rule-catalog';
import { createHttpClient, resetHttpAgents, type HttpClient } from '@/engine/http-client';
import {
  PROXY_SETTING_KEYS,
  PROXY_TARGETS,
  PROXY_TARGET_LABELS,
  PROXY_TARGET_HINTS,
  PROXY_BYPASS_PRESETS,
  PROXY_PROBE_TIMEOUT_MS,
  DEFAULT_PROXY_BYPASS,
  isProxyTargetMode,
  isValidProxyUrl,
  maskProxyUrl,
  mergeMaskedProxyUrl,
  parseProxyTargets,
  readRawProxyConfig,
  resolveProxyTargets,
  serializeProxyTargets,
  splitList,
  type ProxyTarget,
  type ProxyTargetMode,
} from '@/engine/proxy-config';
import {
  CORE_DROP_LATENCY_KEY,
  DEFAULT_CORE_DROP_LATENCY_MS,
  CORE_TEST_URLS_KEY,
  DEFAULT_CORE_TEST_URLS,
} from '@/services/core-probe.service';
import {
  getFreshThroughputState,
  THROUGHPUT_TEST_URL_KEY,
  THROUGHPUT_STAGE1_TIMEOUT_KEY,
  THROUGHPUT_STAGE2_TIMEOUT_KEY,
  getAllNodeThroughput,
  getStoredThroughputSummary,
  getThroughputJob,
  getFreshThroughputPassedFingerprints,
  startThroughputJob,
  readThroughputSettings,
} from '@/services/throughput-probe.service';
import { getCoreStatus, getLatestCoreRelease, upgradeCore } from '@/services/core-upgrade.service';
import { logWarn } from '@/services/app-logger.service';
import {
  SYNC_PEER_URL_KEY,
  SYNC_TOKEN_KEY,
  SYNC_AUTO_PUSH_KEY,
  readSyncSettings,
  generateSyncToken,
  verifySyncToken,
  mergeSyncPayload,
  pushSyncResults,
  readSyncHistory,
  appendSyncHistory,
  SYNC_MAX_PAYLOAD_BYTES,
} from '@/services/sync.service';
import {
  CHAIN_LAB_LAST_CONFIG_KEY,
  CHAIN_LAB_LAST_ENTRY_KEY,
  CHAIN_LAB_LAST_EXIT_KEY,
  CHAIN_LAB_LAST_TEST_KEY,
  buildChainLabConfig,
  buildHomeExitTestConfig,
  buildWarpEntriesTestConfig,
  buildWarpEntryTestConfig,
  cancelChainTestJob,
  getChainTestJob,
  mergeChainTestJob,
  readChainLabStatus,
  startChainTest,
  type ChainTestJobPublic,
} from '@/services/chain-lab.service';
import {
  WARP_LAB_DEFAULT_ENDPOINTS,
  WARP_LAB_DEFAULT_SNI,
  WARP_LAB_LEGACY_SNIS,
  WARP_LAB_SNI_OPTIONS,
  buildWarpLabMihomoConfig,
  clearWarpLab,
  generateMasqueNodes,
  generateMasqueNodesFromItems,
  maskWarpLabAccount,
  readWarpLabAccount,
  readWarpLabNodes,
  registerMasqueDevice,
  saveWarpLabAccount,
  saveWarpLabNodes,
  type WarpLabNode,
} from '@/services/warp-lab.service';
import {
  HOME_LAB_DEFAULT_INTERVAL_HOURS,
  HOME_LAB_DEFAULT_SOURCE_URL,
  HOME_LAB_MAX_NODES,
  applyHomeLabTunnelResults,
  buildHomeLabMihomoConfig,
  clearHomeLab,
  fetchHomeLabOvpn,
  readHomeLabNodes,
  readHomeLabOvpn,
  readHomeLabSettings,
  refreshHomeLab,
  saveHomeLabSettings,
  testAllHomeLabNodes,
  testHomeLabNode,
} from '@/services/home-lab.service';
import {
  WARP_SCAN_DEFAULT_PORTS,
  WARP_SCAN_DEFAULT_SAMPLE,
  WARP_SCAN_H2_SUBNETS,
  WARP_SCAN_H3_IPS,
  WARP_SCAN_LAST_KEY,
  WARP_SCAN_MAX_COMBOS,
  WARP_SCAN_PORTS,
  cancelWarpScanJob,
  getWarpScanJob,
  startWarpScan,
  type WarpScanJobPublic,
  type WarpTransport,
} from '@/services/warp-scan.service';

/**
 * 请求是否走 https。
 * 直连时看 URL 协议；nginx / tailscale serve 等反代后面 URL 永远是 http，
 * 由反代给的 x-forwarded-proto 决定。决定 session cookie 要不要带 Secure 属性
 * （明文 http 下带 Secure 会被浏览器整条丢弃 → 登录后立刻掉线）。
 */
function isHttpsRequest(c: { req: { url: string; header: (name: string) => string | undefined } }): boolean {
  const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '');
  return proto === 'https';
}

/**
 * 恒定时间字符串比较（防时序侧信道）。
 * 不用 crypto.subtle.timingSafeEqual（各运行时支持不一），
 * 自实现：先比对长度避免泄漏，再逐字节异或累加，时间与内容无关。
 * 用于比较长期有效的订阅访问密钥。
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export interface AppDeps {
  repos: Repositories;
  auth: AuthService;
  subscriptions: SubscriptionService;
  config: ConfigService;
  adminPassword: string;
  /** 订阅内容抓取函数（含 SSRF 防护）；代理策略由设置页「订阅拉取」统一决定 */
  fetchRaw: (url: string) => Promise<string>;
  /** 节点解析管线（parser 完成后注入） */
  parseContent: (content: string, source: string) => Promise<unknown[]>;
  /** 规则目录同步服务（可选注入，默认内部构造） */
  catalogSync?: CatalogSyncService;
  /** KV 存储（可选）：提供时可启用跨实例 KV 限流（生产建议注入） */
  storage?: KVStorage;
  /** 按用途区分的出网客户端（可选注入；默认按 repos.settings 构造） */
  http?: HttpClient;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const { repos, auth, subscriptions, config } = deps;
  // 裸 KV 存储：探测引擎/健康数据/操作日志/快照缓存都直接读写它。
  // 曾用 `repos.settings as unknown as KVStorage` 强转 —— 但 KvSettingsRepository 只有 get/set，
  // 没有 list/put：导致 GET /api/nodes/health 抛 500，且探测引擎在订阅更新后静默失败（异常被 waitUntil 吞掉），一条健康数据都写不进去。
  const storage: KVStorage = deps.storage ?? repos.kv;
  // v2.46.0：按目标区分的出网客户端（5 个目标各自三态），节点测活不经过它
  const http: HttpClient = deps.http ?? createHttpClient(repos.settings);
  // v2.32: 配置快照缓存(用于订阅生效)
  // 配置快照的失效已下沉到 subscription.service / config.service（v2.38.6），路由层不再直接持有缓存实例。
  // 规则目录同步服务：默认用 http-client 拉 GitHub；测试可注入 mock
  const catalogSync: CatalogSyncService =
    deps.catalogSync ??
    createCatalogSyncService(repos, (url) => http.fetch('rules', url, { timeoutMs: 15_000 }).then((r) => {
      if (!r.ok) throw new Error(`fetch ${url} failed: ${r.status}`);
      return r.text();
    }));

  // ============ 全局错误处理 ============
  app.onError(errorHandler);

  // ============ 响应压缩 ============
  // 大响应（首页 HTML 107KB、/api/nodes 86KB、输出配置 120KB）不压缩会浪费带宽，
  // 走 Tailscale 远程访问时尤其明显。用 hono 自带中间件，零新依赖。
  // 注意：c.json() 不带 Content-Length，hono 的 1KB 阈值对它不生效，小响应也会被压
  // （几十字节的开销，忽略不计）。
  app.use('*', compress());

  // ============ Health ============
  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  // ============ Meta（项目信息，公开） ============
  // app_name：用户自定义站点名（设置页保存），登录前也需显示，故放公开接口
  app.get('/api/meta', async (c) => {
    const appName = await repos.settings.get('app_name');
    // v2.44.2：侧栏/登录页版本号来自这里的 APP_META.version。
    // 禁止缓存，避免升级镜像后浏览器仍渲染旧版本号。
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.json({
      success: true,
      data: { meta: APP_META, app_name: appName ?? APP_META.name },
    });
  });

  // 升级检测：读 GitHub releases 的 Atom 订阅
  // 为什么不用 REST API（/releases/latest）：匿名额度只有 60 次/小时/出口 IP，
  // 共享出口（代理/旁路由）下经常是 403，而 403 会被静默当成「无更新」→ 前端永远不提示。
  // Atom 免鉴权、无配额，实测可用。
  app.get('/api/meta/check-upgrade', async (c) => {
    const FEED = 'https://github.com/bobvane/SUB-Aggregation/releases.atom';
    let payload: unknown;
    try {
      const res = await http.fetch('version', FEED, {
        headers: {
          'User-Agent': 'sub-aggregation',
          'Cache-Control': 'no-cache',
        },
        timeoutMs: 5_000,
      });
      const entry = res.ok ? ((await res.text()).split('<entry>')[1] ?? '') : '';
      const tag = entry.match(/<title>([^<]+)<\/title>/)?.[1] ?? '';
      const url = entry.match(/href="([^"]*\/releases\/tag\/[^"]+)"/)?.[1];
      const latest = tag.trim().replace(/^v/, '');
      if (latest) {
        payload = {
          success: true,
          data: {
            current: APP_META.version,
            latest,
            hasUpdate: isNewerVersion(latest, APP_META.version),
            releaseUrl: url || APP_META.repo,
            checked: true,
          },
        };
      } else {
        payload = {
          success: true,
          data: {
            current: APP_META.version,
            latest: APP_META.version,
            hasUpdate: false,
            checked: false,
            checkError: `http ${res.status}`,
          },
        };
      }
    } catch {
      payload = {
        success: true,
        data: {
          current: APP_META.version,
          latest: APP_META.version,
          hasUpdate: false,
          checked: false,
          checkError: 'network',
        },
      };
    }
    // 页面每次打开/刷新都应读取最新结果，不让浏览器、代理或 NAS 中间层复用旧版本。
    return c.json(payload, 200, {
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
  });

  // ============ Auth ============
  // 敏感操作（登录/改密/改用户名）限流：防暴力破解
  // 优先用 KV 限流（跨实例共享，生产生效）；未注入 storage 时退回单实例内存限流
  const buildRateLimit = (maxRequests: number) =>
    deps.storage
      ? createKvRateLimit(deps.storage, { windowSeconds: 60, maxRequests })
      : rateLimit({ windowSeconds: 60, maxRequests });
  const loginRateLimit = buildRateLimit(10);
  const sensitiveOpRateLimit = buildRateLimit(5);
  app.post('/api/auth/login', loginRateLimit, async (c) => {
    const body = await readBody<{ username?: string; password?: string }>(c);
    if (!body.password || typeof body.password !== 'string') {
      throw ERRORS.INVALID_PARAMETER('password is required');
    }
    // 兼容旧客户端：未传 username 时默认 'admin'
    const username = (body.username || 'admin').trim();

    const token = await auth.login(username, body.password);
    if (!token) {
      return c.json(
        { success: false, error: { code: 'INVALID_PASSWORD', message: 'Invalid password' } },
        401
      );
    }

    c.header('Set-Cookie', createSessionCookie(token, isHttpsRequest(c)));
    return c.json({ success: true, data: { token } });
  });

  app.post('/api/auth/logout', async (c) => {
    const token = getToken(c);
    if (token) {
      await auth.logout(token);
    }
    c.header('Set-Cookie', createClearCookie(isHttpsRequest(c)));
    return c.json({ success: true });
  });

  // 仪表盘数据计算：/api/dashboard 与首屏 bootstrap 共用，避免两处重复
  // v2.36.3：节点口径与「节点列表」页对齐 —— 去重 + 测活健康（存活/不通/已抛弃/上次测活）
  const buildDashboard = async () => {
    const subs = await subscriptions.list();
    // 两种口径各取一次（并行）：enabled=启用订阅的节点，all=含停用订阅的全部节点（用户 2026-09-24）
    // v2.54.0：removed_at 墓碑节点不参与统计（与节点列表口径一致）
    const [nodes, allNodes] = await Promise.all([repos.nodes.getAll(), repos.nodes.getAll(true)]);
    const activeNodes = nodes.filter(n => !n.removed_at);
    const activeAll = allNodes.filter(n => !n.removed_at);
    const lastUpdate = subs.reduce((max, s) => Math.max(max, s.updatedAt), 0);
    const disabled = await config.getDisabledNodes();
    const enabledNodes = activeNodes.filter(n => !disabled.includes(nodeFingerprint(n)));
    // 与 /api/nodes 同口径：统一按 server:port:protocol 去重
    const unique = deduplicateNodes(activeAll);
    // 测活健康（与节点列表页同一数据源 health:latest）—— v2.54.0：一次扫描复用
    const { getAllNodeHealth } = await import('@/services/node-probe.service');
    const healthList = await getAllNodeHealth(storage);
    const healthByFp = new Map(healthList.map(h => [h.fingerprint, h]));
    // v2.54.1：按订阅汇总节点可用情况（仪表盘「需要关注」用）
    const subNodeMap = await repos.nodes.getBySubscriptions(subs.map((s) => s.id));
    const subscriptionHealth = subs.map((s) => ({
      id: s.id,
      name: s.name,
      enabled: s.enabled,
      status: s.status,
      ...summarizeSubscriptionHealth(subNodeMap.get(s.id) ?? [], healthByFp),
    }));
    const dropThreshold = await readDropLatencyMs(repos);
    const dropped = new Set(droppedFingerprintsFromHealth(healthList, dropThreshold));
    const disabledSet = new Set(disabled);
    const lockedSet = new Set(await config.getLockedNodes());
    const outputCountries = new Set(await config.getOutputCountries());
    const throughputState = await getFreshThroughputState(storage);
    const namedUnique = await config.autoNamed(unique);
    let alive = 0, dead = 0, lastProbe = 0, available = 0;
    for (const n of namedUnique) {
      const fp = nodeFingerprint(n);
      const h = healthByFp.get(fp);
      if (h) {
        if (h.status === 'alive') alive++; else dead++;
        if (h.timestamp > lastProbe) lastProbe = h.timestamp;
      }
      if (lockedSet.has(fp)) {
        available++;
      } else if (!disabledSet.has(fp) && !dropped.has(fp)) {
        const country = n.protocol === 'masque' ? '' : (n.metadata?.country || '').toUpperCase();
        const countryOk = outputCountries.size === 0 || (!!country && outputCountries.has(country));
        const throughputOk = !throughputState.active || throughputState.passed.has(fp);
        if (countryOk && throughputOk) available++;
      }
    }
    // 按协议统计：口径与「节点总数」一致（全部订阅）
    const protoCount: Record<string, number> = {};
    activeAll.forEach(n => { const p = n.protocol || 'unknown'; protoCount[p] = (protoCount[p] || 0) + 1; });
    return {
      subscriptions: subs.length,
      failedSubscriptions: subs.filter((s) => s.enabled && s.status === 'error').length,
      enabledSubscriptions: subs.filter(s => s.enabled).length,
      disabledSubscriptions: subs.filter(s => !s.enabled).length,
      nodes: activeAll.length,
      duplicates: activeAll.length - unique.length,
      uniqueNodes: unique.length,
      enabledNodes: enabledNodes.length,
      disabledNodes: disabled.length,
      alive, dead, available,
      droppedNodes: unique.filter(n => dropped.has(nodeFingerprint(n))).length,
      lastProbe: lastProbe || null,
      protoCount,
      lastUpdate: lastUpdate || null,
      status: 'ok',
      subscriptionHealth,
    };
  };

  // 会话 / 首屏 bootstrap
  // 前端原路径是 3 次串行往返：/auth/session → /auth/username → /dashboard
  // 带 ?page=dashboard 时一次返回「登录态 + 用户名 + 首屏数据」，首次渲染只需 1 次往返。
  // 不传 page（或传其他页）时不计算仪表盘，避免为没在看的页面白做 KV 读取。
  app.get('/api/auth/session', async (c) => {
    const token = getToken(c);
    const authenticated = token ? await auth.validateSession(token) : false;
    if (!authenticated) {
      return c.json({ success: true, data: { authenticated: false } });
    }
    const page = c.req.query('page') || '';
    const [username, dashboard] = await Promise.all([
      auth.getUsername(),
      page === 'dashboard' ? buildDashboard() : Promise.resolve(undefined),
    ]);
    return c.json({ success: true, data: { authenticated: true, username, page: page || null, dashboard } });
  });

  // ============ 受保护路由（需认证） ============
  app.use('/api/subscriptions/*', requireAuth(auth));
  app.use('/api/nodes/*', requireAuth(auth));
  app.use('/api/rules/*', requireAuth(auth));
  app.use('/api/dashboard', requireAuth(auth));

  // ============ Subscription API ============

  // 获取订阅列表
  app.get('/api/subscriptions', async (c) => {
    const list = await subscriptions.list();
    return c.json({
      success: true,
      data: list.map((s) => ({
        id: s.id,
        name: s.name,
        url: s.url,
        enabled: s.enabled,
        status: s.status,
        nodeCount: s.nodeCount ?? 0,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        lastFetchAt: s.lastFetchAt ?? null,
        errorMessage: s.errorMessage ?? null,
        retryCount: s.retryCount ?? 0,
        nextRetryAt: s.nextRetryAt ?? null,
        lastErrorAt: s.lastErrorAt ?? null,
      })),
    });
  });

  // 创建订阅
  app.post('/api/subscriptions', requireAuth(auth), async (c) => {
    const body = await readBody<{ name?: string; url?: string }>(c);
    if (!body.name || typeof body.name !== 'string' || body.name.trim().length === 0) {
      throw ERRORS.INVALID_PARAMETER('name is required');
    }
    if (!body.url || typeof body.url !== 'string') {
      throw ERRORS.INVALID_PARAMETER('url is required');
    }

    const sub = await subscriptions.create(body.name.trim(), body.url.trim());
    // v2.35: 新增订阅完成后同样触发全量测活（§8 触发点 3/4），不阻塞响应
    c.executionCtx?.waitUntil(
      (async () => {
        try {
          const { probeAllNodes } = await import('@/services/node-probe.service');
          const nodes = deduplicateNodes((await repos.nodes.getAll()).filter((n) => !n.removed_at));
          await probeAllNodes(nodes, storage);
        } catch (e) {
          console.warn(`[SubscriptionCreate:${sub.id}] 节点测活失败(后台,不阻塞): ${(e as Error).message}`);
        }
      })()
    );
    return c.json({ success: true, data: { id: sub.id } }, 201);
  });

  // 获取单个订阅
  app.get('/api/subscriptions/:id', async (c) => {
    const id = c.req.param('id');
    const sub = await subscriptions.getById(id);
    if (!sub) throw ERRORS.SUBSCRIPTION_NOT_FOUND();
    return c.json({ success: true, data: { id: sub.id, name: sub.name, url: sub.url } });
  });

  // 编辑订阅名称 / 地址
  app.patch('/api/subscriptions/:id', async (c) => {
    const id = c.req.param('id') as string;
    const body = await readBody<{ name?: unknown; url?: unknown }>(c);
    const hasName = body.name !== undefined;
    const hasUrl = body.url !== undefined;

    if (!hasName && !hasUrl) {
      throw ERRORS.INVALID_PARAMETER('name or url is required');
    }
    if (hasName && (typeof body.name !== 'string' || body.name.trim().length === 0)) {
      throw ERRORS.INVALID_PARAMETER('name must be a non-empty string');
    }
    if (hasUrl && (typeof body.url !== 'string' || body.url.trim().length === 0)) {
      throw ERRORS.INVALID_PARAMETER('url must be a non-empty string');
    }

    const sub = await subscriptions.updateDetails(id, {
      ...(hasName ? { name: (body.name as string).trim() } : {}),
      ...(hasUrl ? { url: (body.url as string).trim() } : {}),
    });
    if (!sub) throw ERRORS.SUBSCRIPTION_NOT_FOUND();

    return c.json({
      success: true,
      data: {
        id: sub.id,
        name: sub.name,
        url: sub.url,
        enabled: sub.enabled,
        status: sub.status,
        nodeCount: sub.nodeCount ?? 0,
        updatedAt: sub.updatedAt,
        errorMessage: sub.errorMessage ?? null,
        retryCount: sub.retryCount ?? 0,
        nextRetryAt: sub.nextRetryAt ?? null,
        lastErrorAt: sub.lastErrorAt ?? null,
      },
    });
  });

  // 删除订阅
  app.delete('/api/subscriptions/:id', async (c) => {
    const id = c.req.param('id');
    const deleted = await subscriptions.delete(id);
    if (!deleted) throw ERRORS.SUBSCRIPTION_NOT_FOUND();
    return c.json({ success: true });
  });

  // 启用/停用订阅(不删除,留待以后再用)
  app.post('/api/subscriptions/:id/enabled', async (c) => {
    const id = c.req.param('id') as string;
    const body = await readBody<{ enabled?: boolean }>(c);
    if (typeof body.enabled !== 'boolean') {
      throw ERRORS.INVALID_PARAMETER('enabled is required');
    }
    const sub = await subscriptions.setEnabled(id, body.enabled);
    if (!sub) throw ERRORS.SUBSCRIPTION_NOT_FOUND();
    // 缓存失效已下沉到 subscription.service.setEnabled（v2.38.6），避免双重 version++。
    return c.json({ success: true, data: { id: sub.id, enabled: sub.enabled } });
  });

  // 更新订阅（重新抓取解析）
  // 更新订阅（重新抓取解析）。加 KV 限流防资源滥用（v2.23.0）
  // v2.32: 返回 Subscription Diff 结果（新增/删除/保持/变化）
  app.post('/api/subscriptions/:id/update', sensitiveOpRateLimit, async (c) => {
    const id = c.req.param('id') as string;
    try {
      const { nodeCount, diff } = await subscriptions.update(id, deps.fetchRaw);
      // v2.32: 更新完成后触发节点测活引擎（全量扫描）
      c.executionCtx?.waitUntil(
        (async () => {
          try {
            const { probeAllNodes } = await import('@/services/node-probe.service');
            const nodes = deduplicateNodes((await repos.nodes.getAll()).filter((n) => !n.removed_at));
            await probeAllNodes(nodes, storage);
          } catch (e) {
            console.warn(`[SubscriptionUpdate:${id}] 节点测活失败(后台,不阻塞): ${(e as Error).message}`);
          }
        })()
      );
      // v2.32: IP 地理预填充改为后台执行（waitUntil），不再同步阻塞订阅更新响应
      // 之前同步 prewarmIpGeo 会让手动更新在节点多/未识别多时拖到 >15s，被前端 AbortController 掐断报「signal is aborted without reason」
      // v2.21.0：executionCtx 空值防御——Hono 未传第三参时（某些调用路径），
      // c.executionCtx 为 undefined，直接 waitUntil 会抛 'This context has no ExecutionContext'
      c.executionCtx?.waitUntil(
        (async () => {
          try {
            const nodes = deduplicateNodes((await repos.nodes.getAll()).filter((n) => !n.removed_at));
            const servers = geoLookupServers(nodes);
            if (servers.length > 0) {
              const geoService = await import('@/services/ip-geo.service');
              const ipGeoCache = { get: (k: string) => repos.settings.get(k), set: (k: string, v: string, ttl?: number) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined) };
              const geoResult = await geoService.prewarmIpGeo(servers, ipGeoCache, http.asFetch('geo'));
              // v2.25.0：预热后若有未识别 IP 则激活 GeoRetry 门闩，唤醒每分钟 cron 继续重查
              const unlocated = await geoService.filterUnlocatedServers(servers, ipGeoCache);
              await geoService.activateGeoRetry(unlocated.length, repos.settings);
              console.warn(`[SubscriptionUpdate:${id}] IP地理预填充完成(后台): 总数 ${geoResult.total}，已缓存 ${geoResult.cached}，新查 ${geoResult.queried}，解析成功 ${geoResult.resolved}，失败 ${geoResult.failed}，剩余未识别 ${unlocated.length}`);
            }
          } catch (e) {
            console.warn(`[SubscriptionUpdate:${id}] IP地理预填充失败(后台,不阻塞): ${(e as Error).message}`);
          }
        })()
      );
      return c.json({ success: true, data: { nodeCount, diff } });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw ERRORS.FETCH_FAILED((err as Error).message);
    }
  });

  // ============ Node API ============

  // 获取节点列表（可选按订阅过滤）；统一按 server:port:protocol 去重
  app.get('/api/nodes', async (c) => {
    const subscriptionId = c.req.query('subscriptionId');
    const disabled = new Set(await config.getDisabledNodes());
    // 熔断抛弃（连续失败 3 次 / 超过延迟阈值）—— 前端要能看到"哪些被抛弃了"
    // v2.54.0：一次健康快照同时供 dropped 判定与状态映射使用（原来扫两遍），
    // 阈值改读 core_drop_latency_ms，与 getDroppedNodes() 完全同口径（旧代码读的是 legacy key 并强制 ≤2000）。
    const { getAllNodeHealth, nodeLatencyMs } = await import('@/services/node-probe.service');
    const healthList = await getAllNodeHealth(storage);
    const dropLatencyMs = await readDropLatencyMs(repos);
    const dropped = new Set(droppedFingerprintsFromHealth(healthList, dropLatencyMs));
    // v2.36.9：锁定节点（无视测活/延迟，强制进配置）
    const locked = new Set(await config.getLockedNodes());
    // 输出国家组：非空时，未勾选国家（含未识别国家）的节点不进入输出配置
    const outputCountries = new Set(await config.getOutputCountries());
    const healthByFp = new Map(healthList.map(h => [h.fingerprint, h]));
    const throughputList = await getAllNodeThroughput(storage);
    const throughputByFp = new Map(throughputList.map(t => [t.fingerprint, t]));
    const throughputState = await getFreshThroughputState(storage);
    const mapper = (n: import('@/models/node').Node) => {
      const fp = nodeFingerprint(n);
      const h = healthByFp.get(fp);
      const tp = throughputByFp.get(fp);
      // v2.50.0：所有协议统一由 mihomo 核心测速（含 UDP 协议），probeApplicable 恒 true。
      const probeApplicable = true;
      // v2.50.8：masque 不做国家码，即使 metadata 里有历史残留也不展示
      const country = n.protocol === 'masque' ? '' : (n.metadata?.country ?? '');
      // 国家未启用：白名单生效时，国家为空或不在白名单内，且未锁定 → 不进入输出配置
      const countryExcluded = outputCountries.size > 0
        && !locked.has(fp)
        && (!country || !outputCountries.has(country.toUpperCase()));
      // v2.55.2「可用节点」：锁定 或（地区/延迟/未禁用通过 + 吞吐已通过）。
      // 没有任何 7 天内吞吐结果（未启用筛选）时沿用旧规则，避免免费 VPS 上未筛选就全灭。
      const available = locked.has(fp) || (
        !disabled.has(fp) && !dropped.has(fp) && !countryExcluded
        && (!throughputState.active || throughputState.passed.has(fp))
      );
      return {
        name: n.name,
        protocol: n.protocol,
        // v2.50.5：MASQUE 的 h2/h3 只影响展示与标识；没有该字段时为 null
        masqueNetwork: n.masqueNetwork ?? null,
        server: n.server,
        port: n.port,
        tls: n.tls ?? false,
        country,
        link: nodeToLink(n),
        fingerprint: fp,
        enabled: !disabled.has(fp),
        // 2026-11-10：节点列表「移出配置」按钮的正向状态；与 enabled 互为反义，
        // 保留 enabled 兼容既有调用方，前端新按钮使用 excluded。
        excluded: disabled.has(fp),
        locked: locked.has(fp),
        dropped: dropped.has(fp),
        countryExcluded,
        probeApplicable,
        healthStatus: h?.status ?? null,
        statusMachine: h?.statusMachine ?? null,
        score: h?.score ?? null,
        latency: h ? nodeLatencyMs(h) : null,
        healthTimestamp: h?.timestamp ?? null,
        error: h?.error ?? null,
        throughputMbps: tp?.ok && tp.mbps != null ? tp.mbps : null,
        throughputFailed: tp ? !tp.ok : false,
        throughputTimestamp: tp?.timestamp ?? null,
        available,
      };
    };
    if (subscriptionId) {
      const nodes = (await repos.nodes.getBySubscription(subscriptionId)).filter((n) => !n.removed_at);
      return c.json({
        success: true,
        data: (await config.autoNamed(nodes)).map(mapper),
        outputCountries: [...outputCountries],
      });
    }
    // v2.36.6：与仪表盘同口径 —— 含停用订阅的全部节点（此前仅启用订阅，两页数字对不上）
    // v2.54.0：removed_at 墓碑节点不进入节点列表
    const all = (await repos.nodes.getAll(true)).filter((n) => !n.removed_at);
    const original = all.length;
    const unique = deduplicateNodes(all);
    // v2.50.8：masque 的 server 是 anycast 入口，不参与 IP 归属地统计
    const geoUnlocated = await config.countUnlocatedGeo(geoLookupServers(unique));
    return c.json({
      success: true,
      data: (await config.autoNamed(unique)).map(mapper),
      stats: { original, duplicates: original - unique.length, unique: unique.length, geoUnlocated, dropLatencyMs },
      outputCountries: [...outputCountries],
    });
  });

  // 输出国家组：自由多选，长期保存；未勾选国家默认不进入输出配置。
  // GET 返回全部已知国家（附当前节点数）+ 已选集合，供弹窗渲染。
  app.get('/api/nodes/countries', async (c) => {
    const all = deduplicateNodes((await repos.nodes.getAll(true)).filter((n) => !n.removed_at));
    const named = await config.autoNamed(all);
    const counts = new Map<string, number>();
    for (const n of named) {
      const code = (n.metadata?.country || '').toUpperCase();
      if (code) counts.set(code, (counts.get(code) || 0) + 1);
    }
    const selected = await config.getOutputCountries();
    // 返回全部已知国家（含当前无节点的，count=0），前端默认只展示有节点的，勾选“显示全部”后展示完整列表。
    const available = Object.keys(COUNTRIES)
      .map((code) => ({
        code,
        name: COUNTRIES[code].name,
        flag: countryFlag(code),
        count: counts.get(code) || 0,
      }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
    return c.json({
      success: true,
      data: { available, selected, enabled: selected.length > 0 },
    });
  });

  // 保存输出国家组（空数组 = 不过滤，保留全部）
  app.put('/api/nodes/countries', async (c) => {
    const body = await readBody<{ countries?: unknown }>(c);
    const list = Array.isArray(body.countries) ? body.countries : [];
    const codes = list.filter((x): x is string => typeof x === 'string');
    const valid = new Set(Object.keys(COUNTRIES));
    const invalid = codes.filter((x) => !valid.has(x.toUpperCase()));
    if (invalid.length > 0) {
      return c.json({
        success: false,
        error: { code: 'INVALID_PARAMETER', message: `包含未知国家码：${invalid.join(', ')}` },
      }, 400);
    }
    await config.setOutputCountries(codes);
    return c.json({
      success: true,
      data: { selected: await config.getOutputCountries() },
    });
  });

  // 手动触发重新检测未识别国家码（复用 prewarmIpGeo 批次+限流管线）
  // body: { scope?: 'unlocated' }，默认仅重检未识别项（省 ip-api 免费额度）
  app.post('/api/nodes/geo-redetect', async (c) => {
    const body = await readBody<{ scope?: string }>(c);
    const all = (await repos.nodes.getAll()).filter((n) => !n.removed_at);
    const unique = deduplicateNodes(all);
    // v2.50.8：masque 不参与国家码重检
    const servers = geoLookupServers(unique);
    // 1. 并发锁：同一次检测进行中返回 409
    const LOCK_KEY = 'geo_redetect_lock';
    const lockRaw = await repos.settings.get(LOCK_KEY);
    if (lockRaw) {
      try {
        const lock = JSON.parse(lockRaw) as { ts: number };
        if (Date.now() - lock.ts < 60 * 1000) {
          return c.json({ success: false, error: { code: 'GEO_SCAN_IN_PROGRESS', message: '检测已在进行中，请稍候' } }, 409);
        }
      } catch {
        // 锁格式异常视为可用
      }
    }
    await repos.settings.set(LOCK_KEY, JSON.stringify({ ts: Date.now() }));

    const ipGeoCache = { get: (k: string) => repos.settings.get(k), set: (k: string, v: string, ttl?: number) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined) };
    // 2. 统计重检前未识别数（countUnlocatedGeo 返回的即未识别数）
    const unlocatedBefore = await config.countUnlocatedGeo(servers);
    // 3. 仅重检未识别项（默认 scope='unlocated'），全量则为所有 server
    const targets = body.scope === 'all' ? servers : await config.getUnlocatedServers(servers);
    // 与 prewarmIpGeo 返回同构；没有待检测项时保持真实 0（不是占位数据）
    let result: PrewarmResult = {
      total: 0, cached: 0, queried: 0, resolved: 0, failed: 0, unresolved: 0,
      requests: emptyGeoRequestStats(),
    };
    try {
      if (targets.length > 0) {
        result = await prewarmIpGeo(targets, ipGeoCache, http.asFetch('geo'));
      }
    } finally {
      // 释放锁：settings 无 delete，用一个过期时间戳(旧)覆盖，锁检查依 TTL 判定为可用
      await repos.settings.set(LOCK_KEY, JSON.stringify({ ts: 0 }));
    }
    // 4. 统计重检后未识别数 + 列出仍未识别的 server（诊断用：域名/IP/保留段形态一眼可辨）
    const unlocatedAfter = await config.countUnlocatedGeo(servers);
    const unlocatedServers = (await config.getUnlocatedServers(servers)).slice(0, 50);
    // v2.25.0：重检后仍有未识别 IP → 激活 GeoRetry 门闩，由每分钟 cron 继续兜底重查
    try {
      await (await import('@/services/ip-geo.service')).activateGeoRetry(unlocatedAfter, repos.settings);
    } catch {
      // 激活失败不阻塞正常响应
    }
    // 口径说明（v2.38.5）：
    //   serverTotal     —— 参与本次检测的全部服务器数
    //   targets         —— 其中「未识别国家码」、真正需要检测的服务器数（= result.total）
    //   cached/queried  —— IP 级：命中缓存 / 实际发起查询的 IP 数
    //   resolved/failed —— 服务器级：已识别成功 / 已查询但仍无国家
    //   unresolved      —— 服务器级：地址解析不出 IP，未进入查询（不伪装成 0）
    return c.json({
      success: true,
      data: {
        // v2.38.6：回显本次作用域，前端据此区分「补全未识别」与「全量重检」
        scope: body.scope === 'all' ? 'all' : 'unlocated',
        serverTotal: servers.length,
        targets: targets.length,
        total: result.total,
        cached: result.cached,
        queried: result.queried,
        resolved: result.resolved,
        failed: result.failed,
        unresolved: result.unresolved,
        unlocatedBefore: unlocatedBefore,
        unlocatedAfter,
        unlocatedServers,
        // v2.38.6：真实外部请求计数（Google/Cloudflare DoH、ip-api、缓存命中、限流跳过）
        requests: result.requests,
      },
    });
  });

  // 读取未识别国家码自动重试的当前状态（v2.19.1，前端节点列表提示用）
  // 返回: { retryCount, unlocatedServers[] } —— 连续重试 10 次后仍剩的 IP 供界面提示「建议检查节点正确性」
  app.get('/api/nodes/geo-pending', async (c) => {
    const retryRaw = await repos.settings.get('geo_pending_retry');
    const resultRaw = await repos.settings.get('geo_pending_result');
    let retryCount = 0;
    let lastRetryTs: number | null = null;
    try {
      if (retryRaw) {
        const p = JSON.parse(retryRaw) as { count?: number; ts?: number };
        retryCount = p.count || 0;
        lastRetryTs = p.ts ?? null;
      }
    } catch {}
    let unlocatedServers: string[] = [];
    let resultTs: number | null = null;
    try {
      if (resultRaw) {
        const r = JSON.parse(resultRaw) as { unlocatedServers?: string[]; ts?: number };
        unlocatedServers = Array.isArray(r.unlocatedServers) ? r.unlocatedServers : [];
        resultTs = r.ts ?? null;
      }
    } catch {}
    return c.json({
      success: true,
      data: { retryCount, lastRetryTs, unlocatedServers, resultTs },
    });
  });

  // 设置节点启用状态（保存禁用列表）
  app.put('/api/nodes/enabled', async (c) => {
    const body = await readBody<{ enabled?: string[] }>(c);
    const enabled = Array.isArray(body.enabled) ? body.enabled : [];
    // 传入的是启用列表，反向存储为禁用列表
    const all = (await repos.nodes.getAll()).filter((n) => !n.removed_at);
    const allFingerprints = all.map((n) => nodeFingerprint(n));
    const enabledSet = new Set(enabled);
    const disabled = allFingerprints.filter((fp) => !enabledSet.has(fp));
    await config.setDisabledNodes(disabled);
    return c.json({ success: true, data: { disabledCount: disabled.length } });
  });

  // v2.36.9：切换节点锁定（锁定 = 无视测活/延迟/禁用，强制进配置）
  app.post('/api/nodes/locked', async (c) => {
    const body = await readBody<{ fingerprint?: string; locked?: boolean }>(c);
    if (!body.fingerprint || typeof body.locked !== 'boolean') {
      throw ERRORS.INVALID_PARAMETER('fingerprint and locked are required');
    }
    const current = await config.getLockedNodes();
    const next = body.locked
      ? [...new Set([...current, body.fingerprint])]
      : current.filter((fp) => fp !== body.fingerprint);
    await config.setLockedNodes(next);

    // 2026-11-10：与「移出配置」互斥。锁定 = 强制进配置，若该节点此前被手工排除，
    // 锁定时自动恢复，避免两个按钮状态自相矛盾（前端也会同步清掉 excluded）。
    let restored = false;
    if (body.locked) {
      const disabled = await config.getDisabledNodes();
      if (disabled.includes(body.fingerprint)) {
        await config.setDisabledNodes(disabled.filter((fp) => fp !== body.fingerprint));
        restored = true;
      }
    }
    return c.json({
      success: true,
      data: { fingerprint: body.fingerprint, locked: body.locked, lockedCount: next.length, restored },
    });
  });

  // 2026-11-10：单节点「移出配置」/「恢复」（手工排除，不进入配置表）
  // 复用 setting:disabled_nodes；相比 PUT /api/nodes/enabled 无需传全量启用列表，
  // 避免多标签/并发操作互相覆盖。
  // 与锁定互斥：getNodes() 的优先级是 locked > disabled，若已锁定节点只写 disabled，
  // 按钮点了却仍会强制进配置。因此移出配置时一并解锁；「恢复」不自动重新锁定。
  app.post('/api/nodes/excluded', async (c) => {
    const body = await readBody<{ fingerprint?: string; excluded?: boolean }>(c);
    if (!body.fingerprint || typeof body.excluded !== 'boolean') {
      throw ERRORS.INVALID_PARAMETER('fingerprint and excluded are required');
    }
    const fp = body.fingerprint;
    const current = await config.getDisabledNodes();
    const next = body.excluded
      ? [...new Set([...current, fp])]
      : current.filter((x) => x !== fp);
    await config.setDisabledNodes(next);

    let unlocked = false;
    if (body.excluded) {
      const locked = await config.getLockedNodes();
      if (locked.includes(fp)) {
        await config.setLockedNodes(locked.filter((x) => x !== fp));
        unlocked = true;
      }
    }
    return c.json({
      success: true,
      data: { fingerprint: fp, excluded: body.excluded, unlocked, excludedCount: next.length },
    });
  });

  // ============ Rule API ============

  // 获取规则列表
  app.get('/api/rules', async (c) => {
    const rules = await repos.rules.list();
    return c.json({ success: true, data: rules });
  });

  // 创建规则
  app.post('/api/rules', async (c) => {
    const body = await readBody<{ name?: string; type?: string; pattern?: string }>(c);
    if (!body.name || !body.type || !body.pattern) {
      throw ERRORS.INVALID_PARAMETER('name, type, pattern are required');
    }
    if (!['include', 'exclude', 'replace'].includes(body.type)) {
      throw ERRORS.INVALID_PARAMETER('type must be include|exclude|replace');
    }
    const rule = await repos.rules.create({
      name: body.name,
      type: body.type as 'include' | 'exclude' | 'replace',
      pattern: body.pattern,
    });
    return c.json({ success: true, data: { id: rule.id } }, 201);
  });

  // 删除规则
  app.delete('/api/rules/:id', async (c) => {
    const id = c.req.param('id');
    const deleted = await repos.rules.delete(id);
    if (!deleted) throw ERRORS.NOT_FOUND('Rule not found');
    return c.json({ success: true });
  });

  // ============ Dashboard API ============

  app.get('/api/dashboard', async (c) => {
    return c.json({ success: true, data: await buildDashboard() });
  });

  // ============ Output API ============

  // v2.38.6：输出配置同步状态。
  // 必须注册在 /api/output/:format 之前，否则会被当成 format="status"。
  // 所有数字来自真实数据（getNodes 口径 + 快照版本），不推算、不伪造“进行中”。
  app.get('/api/output/status', requireAuth(auth), async (c) => {
    const status = await config.outputStatus();
    const { getGeoRetryGate } = await import('@/services/ip-geo.service');
    const gate = await getGeoRetryGate(repos.settings);
    return c.json({
      success: true,
      data: {
        ...status,
        formats: {
          // mihomo 走版本化快照；其余格式每次实时生成 —— 状态必须分开表达
          mihomo: status.snapshot
            ? { mode: 'snapshot', state: 'generated', version: status.snapshot.version, generatedAt: status.snapshot.generatedAt }
            : { mode: 'snapshot', state: 'not-generated' },
          others: { mode: 'live' },
        },
        background: {
          geoRetryActive: gate.active,
          // 只有 GeoRetry 门闩是真实持久化的任务状态；其余后台任务没有状态记录
          note: gate.active
            ? '国家码补全仍在后台重试'
            : '后台任务状态未记录（无法确认是否有任务正在运行）',
        },
      },
    });
  });

  // v2.38.6：手动刷新输出配置。
  // 只做：失效快照 → 立即生成 mihomo → 回报真实结果。
  // 不重拉订阅、不重新测速、不触发国家码全量检测（生成期只读已有缓存，缺缓存才按既有逻辑补查）。
  let outputRefreshing = false;
  app.post('/api/output/refresh', requireAuth(auth), async (c) => {
    if (outputRefreshing) {
      return c.json({ success: false, error: { code: 'REFRESH_IN_PROGRESS', message: '正在刷新输出配置，请稍候' } }, 409);
    }
    outputRefreshing = true;
    const t0 = Date.now();
    try {
      await config.resetCache();
      const content = await config.generate('mihomo');
      const status = await config.outputStatus();
      return c.json({
        success: true,
        data: {
          generated: content.length > 0,
          bytes: content.length,
          tookMs: Date.now() - t0,
          dataVersion: status.dataVersion,
          stale: status.stale,
          nodes: status.nodes,
          generatedAt: status.lastGeneratedAt,
        },
      });
    } finally {
      outputRefreshing = false;
    }
  });

  // 通用配置输出：/api/output/{format}（需登录）
  // 支持: mihomo / singbox / v2ray / v2rayn / nekoray / shadowrocket
  app.get('/api/output/:format', requireAuth(auth), async (c) => {
    const format = c.req.param('format') ?? '';
    const allowedFormats = ['mihomo', 'singbox', 'v2ray', 'v2rayn', 'nekoray', 'shadowrocket'];
    if (!allowedFormats.includes(format)) {
      throw ERRORS.INVALID_PARAMETER('Unsupported format');
    }
    const result = await config.generateOutput(format as Parameters<typeof config.generateOutput>[0]);
    c.header('Content-Type', result.contentType);
    c.header('Content-Disposition', `attachment; filename="${result.filename}"`);
    return c.body(result.content);
  });

  // ============ 订阅输出端点（无需登录，供客户端直接使用） ============

  // 获取持久订阅访问密钥（前端用它拼订阅链接）
  // 存 KV：首次生成，长期有效；不随 session 过期
  app.get('/api/sub-key', requireAuth(auth), async (c) => {
    let key = await repos.settings.get('sub_key');
    if (!key) {
      key = crypto.randomUUID();
      await repos.settings.set('sub_key', key);
    }
    return c.json({ success: true, data: { key } });
  });

  // 校验订阅访问令牌：
  // 1. 命中的是持久订阅 key（sub_key，推荐，客户端长期可用）
  // 2. 兼容旧版：命中的是 session token（仅浏览器会话内有效）
  async function validateSubToken(token: string): Promise<boolean> {
    if (!token) return false;
    const subKey = await repos.settings.get('sub_key');
    if (subKey && constantTimeEqual(token, subKey)) return true;
    // 兼容旧版 session token
    return auth.validateSession(token);
  }

  // 通用订阅端点：/sub/{format}/{token}
  // 支持: mihomo / singbox / v2ray / v2rayn / nekoray / shadowrocket
  app.get('/sub/:format/:token', async (c) => {
    const token = c.req.param('token') ?? '';
    const format = c.req.param('format') ?? '';
    const valid = await validateSubToken(token);
    if (!valid) {
      return c.json({ success: false, error: { code: 'AUTH_REQUIRED', message: 'Invalid token' } }, 401);
    }

    const allowedFormats = ['mihomo', 'singbox', 'v2ray', 'v2rayn', 'nekoray', 'shadowrocket'];
    if (!allowedFormats.includes(format)) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'Unsupported format' } }, 400);
    }

    const result = await config.generateOutput(format as Parameters<typeof config.generateOutput>[0]);
    return new Response(result.content, {
      headers: {
        'Content-Type': result.contentType,
        'Content-Disposition': `attachment; filename="${result.filename}"`,
      },
    });
  });

  // ============ Rules API (分流规则) ============

  // 获取预定义规则大类（已合并用户自定义规则，前端规则页的数据源）
  app.get('/api/rules/groups', async (c) => {
    const groups = await config.getMergedGroups();
    return c.json({ success: true, data: { groups } });
  });

  // 获取规则分类目录（动态：KV 优先，KV 空回退内置 seed）
  // 供扫描/搜索/添加。可搜索 q 过滤、type 过滤、limit 截断。
  app.get('/api/rules/catalog', async (c) => {
    const { entries, fromKv } = await catalogSync.getCatalog();
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const typeFilter = (c.req.query('type') || '').trim().toLowerCase();
    const limit = Math.min(Number(c.req.query('limit') || 5000), 5000);
    let catalog = entries;
    if (typeFilter && ['aggregate', 'site', 'tld'].includes(typeFilter)) {
      catalog = catalog.filter((e) => e.type === typeFilter);
    }
    if (q) {
      catalog = catalog.filter((e) => e.id.toLowerCase().includes(q));
    }
    // 返回各类型计数，前端用于渲染 chips 徽标
    const typeCounts = {
      aggregate: entries.filter((e) => e.type === 'aggregate').length,
      site: entries.filter((e) => e.type === 'site').length,
      tld: entries.filter((e) => e.type === 'tld').length,
    };
    return c.json({
      success: true,
      data: {
        meta: { source: 'MetaCubeX/meta-rules-dat', total: entries.length, fromKv, typeCounts },
        catalog: catalog.slice(0, limit),
      },
    });
  });

  // 获取规则目录状态（需登录，含内部状态）
  app.get('/api/rules/catalog/meta', requireAuth(auth), async (c) => {
    const catalogMeta: RuleCatalogMeta = await repos.ruleCatalog.getMeta();
    return c.json({ success: true, data: { meta: catalogMeta } });
  });

  // 手动刷新规则库（需登录；触发一次扫描，失败时返回 stale 状态）
  app.post('/api/rules/catalog/refresh', requireAuth(auth), async (c) => {
    const result = await catalogSync.sync();
    if (result.status === 'stale') {
      return c.json({
        success: false,
        error: { code: 'UPSTREAM_UNAVAILABLE', message: result.error ?? '上游不可达，已保留旧库' },
      }, 502);
    }
    return c.json({ success: true, data: { ...result } });
  });

  // 获取用户勾选的规则 id 列表
  app.get('/api/rules/selection', async (c) => {
    const ids = await config.getSelectedRuleIds();
    return c.json({ success: true, data: { ids } });
  });

  // 保存用户勾选的规则 id 列表
  app.put('/api/rules/selection', async (c) => {
    const body = await readBody<{ ids?: string[] }>(c);
    if (!Array.isArray(body.ids)) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'ids 必须为数组' } }, 400);
    }
    await config.setSelectedRuleIds(body.ids);
    return c.json({ success: true, data: { ids: body.ids } });
  });

  // 获取整组取消的规则大类 key 列表（v2.27.0 锁死模型）
  app.get('/api/rules/groups/disabled', async (c) => {
    const keys = await config.getDisabledGroupKeys();
    return c.json({ success: true, data: { keys } });
  });

  // 保存整组取消的规则大类 key 列表
  app.put('/api/rules/groups/disabled', async (c) => {
    const body = await readBody<{ keys?: string[] }>(c);
    if (!Array.isArray(body.keys)) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'keys 必须为数组' } }, 400);
    }
    await config.setDisabledGroupKeys(body.keys);
    return c.json({ success: true, data: { keys: body.keys } });
  });

  // 获取用户自定义规则列表
  app.get('/api/rules/custom', async (c) => {
    const rules = await config.getCustomRules();
    return c.json({ success: true, data: { rules } });
  });

  // 添加/更新一条自定义规则
  app.post('/api/rules/custom', async (c) => {
    const body = await readBody<{ id?: string; label?: string; groupKey?: string; target?: string }>(c);
    const id = (body.id || '').trim().toUpperCase();
    if (!id) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'id 不能为空' } }, 400);
    }
    // 规则 id 会流入属性/JS 字符串/RULE-SET 语法，限制字符集防止 XSS 与配置损坏
    if (!/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(id)) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'id 仅允许字母、数字、-_，且不超过 64 字符' } }, 400);
    }
    const groupKey = (body.groupKey || 'user').trim();
    const target = (['PROXY', 'DIRECT', 'REJECT'].includes(body.target || '') ? body.target : 'PROXY') as 'PROXY' | 'DIRECT' | 'REJECT';
    const label = (body.label || id).trim();
    await config.upsertCustomRule({ id, label, groupKey, target });
    return c.json({ success: true, data: { id } });
  });

  // 删除一条自定义规则
  app.delete('/api/rules/custom/:id', async (c) => {
    const id = c.req.param('id').toUpperCase();
    await config.deleteCustomRule(id);
    return c.json({ success: true, data: { id } });
  });

  // ============ Core (mihomo 测速核心) ============

  app.get('/api/core/status', requireAuth(auth), async (c) => {
    const status = await getCoreStatus();
    return c.json({ success: true, data: status });
  });

  app.get('/api/core/latest', requireAuth(auth), async (c) => {
    try {
      const latest = await getLatestCoreRelease(http.asFetch('version'), process.env.GITHUB_TOKEN);
      return c.json({ success: true, data: latest });
    } catch (e) {
      return c.json({ success: false, error: { code: 'CORE_LATEST_FAILED', message: (e as Error).message } }, 502);
    }
  });

  app.post('/api/core/upgrade', requireAuth(auth), sensitiveOpRateLimit, async (c) => {
    try {
      const result = await upgradeCore(http.asFetch('version'), process.env.GITHUB_TOKEN);
      return c.json({ success: true, data: result });
    } catch (e) {
      return c.json({ success: false, error: { code: 'CORE_UPGRADE_FAILED', message: (e as Error).message } }, 502);
    }
  });

  // ============ 家宽实验（独立模块：只读写 home_lab:*） ============

  app.get('/api/home-lab/status', requireAuth(auth), async (c) => {
    const settings = await readHomeLabSettings(storage);
    const nodes = await readHomeLabNodes(storage);
    return c.json({
      success: true,
      data: {
        settings,
        nodes,
        defaults: {
          sourceUrl: HOME_LAB_DEFAULT_SOURCE_URL,
          intervalHours: HOME_LAB_DEFAULT_INTERVAL_HOURS,
          maxNodes: HOME_LAB_MAX_NODES,
        },
      },
    });
  });

  app.post('/api/home-lab/settings', requireAuth(auth), async (c) => {
    const body = await readBody<{
      enabled?: unknown;
      sourceUrl?: unknown;
      intervalHours?: unknown;
    }>(c);
    const patch: { enabled?: boolean; sourceUrl?: string; intervalHours?: number } = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (typeof body.sourceUrl === 'string') {
      const url = body.sourceUrl.trim();
      if (!/^https?:\/\//i.test(url)) {
        return c.json(
          { success: false, error: { code: 'HOME_LAB_BAD_URL', message: '源地址必须是 http(s) URL' } },
          400
        );
      }
      patch.sourceUrl = url;
    }
    if (typeof body.intervalHours === 'number') {
      if (!Number.isInteger(body.intervalHours) || body.intervalHours < 1 || body.intervalHours > 24) {
        return c.json(
          { success: false, error: { code: 'HOME_LAB_BAD_INTERVAL', message: '拉取间隔必须是 1-24 小时' } },
          400
        );
      }
      patch.intervalHours = body.intervalHours;
    }
    const settings = await saveHomeLabSettings(storage, patch);
    return c.json({ success: true, data: { settings } });
  });

  app.get('/api/home-lab/ovpn/:id', requireAuth(auth), async (c) => {
    const id = c.req.param('id') ?? '';
    let ovpn = await readHomeLabOvpn(storage, id);
    // 旧数据（v2.51.1 之前拉取）没有缓存：按需从源补一次
    if (!ovpn) {
      try {
        ovpn = await fetchHomeLabOvpn(storage, id, http.asFetch('subscription'));
      } catch {
        ovpn = null;
      }
    }
    if (!ovpn) {
      return c.json(
        {
          success: false,
          error: {
            code: 'HOME_LAB_NO_OVPN',
            message:
              '该中继的 .ovpn 未缓存：可能是升级前的旧数据，或该中继已从 VPN Gate 列表消失。请点「立即拉取」刷新后再试。',
          },
        },
        404
      );
    }
    return c.json({ success: true, data: { ovpn } });
  });

  // 生成选中中继的完整 mihomo 配置（供 Clash 测试用）
  app.post('/api/home-lab/config', requireAuth(auth), async (c) => {
    const body = await readBody<{ ids?: unknown }>(c);
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((x): x is string => typeof x === 'string').slice(0, 300)
      : undefined;
    try {
      const result = await buildHomeLabMihomoConfig(
        storage,
        http.asFetch('subscription'),
        ids
      );
      return c.json({ success: true, data: result });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_CONFIG_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.post('/api/home-lab/fetch', requireAuth(auth), sensitiveOpRateLimit, async (c) => {
    try {
      const result = await refreshHomeLab(
        storage,
        http.asFetch('subscription'),
        http.asFetch('geo')
      );
      return c.json({ success: true, data: result });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_FETCH_FAILED', message: (e as Error).message } },
        502
      );
    }
  });

  app.post('/api/home-lab/test', requireAuth(auth), async (c) => {
    const body = await readBody<{ id?: unknown }>(c);
    if (typeof body.id !== 'string' || !body.id) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_BAD_ID', message: '缺少节点 id' } },
        400
      );
    }
    const node = await testHomeLabNode(storage, body.id);
    if (!node) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_NOT_FOUND', message: '节点不存在' } },
        404
      );
    }
    return c.json({ success: true, data: { node } });
  });

  app.post('/api/home-lab/test-all', requireAuth(auth), async (c) => {
    const body = await readBody<{ ids?: unknown }>(c);
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((x): x is string => typeof x === 'string').slice(0, 200)
      : undefined;
    const result = await testAllHomeLabNodes(storage, 12, ids);
    return c.json({ success: true, data: result });
  });

  // OpenVPN 隧道测试（与 TCP 端口探测分开；部署机在国内时可能全部失败）
  app.post('/api/home-lab/test-tunnel', requireAuth(auth), async (c) => {
    const body = await readBody<{ ids?: unknown }>(c);
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((x): x is string => typeof x === 'string').slice(0, 20)
      : [];
    if (ids.length === 0) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_BAD_IDS', message: '请选择至少一个中继' } },
        400
      );
    }
    try {
      const config = await buildHomeExitTestConfig(
        storage,
        http.asFetch('subscription'),
        ids
      );
      const job = startChainTest(
        config,
        {
          onFinish: async (finished) => {
            try {
              await applyHomeLabTunnelResults(storage, finished.results);
              await storage.put(CHAIN_LAB_LAST_EXIT_KEY, JSON.stringify(finished));
            } catch {
              // 回写失败不影响任务结果
            }
          },
        },
        { kind: 'home', timeoutMs: 30000 }
      );
      return c.json({ success: true, data: { jobId: job.id, total: job.total } });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_TUNNEL_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.get('/api/home-lab/test-tunnel/:jobId', requireAuth(auth), async (c) => {
    const job = getChainTestJob(c.req.param('jobId') ?? '');
    if (!job) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_TUNNEL_NOT_FOUND', message: '任务不存在或已过期' } },
        404
      );
    }
    return c.json({ success: true, data: job });
  });

  app.post('/api/home-lab/test-tunnel/:jobId/cancel', requireAuth(auth), async (c) => {
    const ok = cancelChainTestJob(c.req.param('jobId') ?? '');
    if (!ok) {
      return c.json(
        { success: false, error: { code: 'HOME_LAB_TUNNEL_NOT_RUNNING', message: '任务不存在或已结束' } },
        404
      );
    }
    return c.json({ success: true, data: { cancelled: true } });
  });

  app.post('/api/home-lab/clear', requireAuth(auth), async (c) => {
    await clearHomeLab(storage);
    return c.json({ success: true, data: { cleared: true } });
  });

  // ============ WARP 实验页（独立模块：不写节点列表/输出/探测） ============

  app.get('/api/warp-lab/status', requireAuth(auth), async (c) => {
    const account = await readWarpLabAccount(storage);
    const nodes = await readWarpLabNodes(storage);
    let lastScan: WarpScanJobPublic | null = null;
    try {
      const raw = await storage.get(WARP_SCAN_LAST_KEY);
      if (raw) lastScan = JSON.parse(raw) as WarpScanJobPublic;
    } catch {
      lastScan = null;
    }
    return c.json({
      success: true,
      data: {
        registered: !!account,
        account: account ? maskWarpLabAccount(account) : null,
        nodes,
        defaults: {
          endpoints: WARP_LAB_DEFAULT_ENDPOINTS,
          sni: WARP_LAB_DEFAULT_SNI,
          sniOptions: WARP_LAB_SNI_OPTIONS,
          legacySnis: WARP_LAB_LEGACY_SNIS,
          ports: WARP_SCAN_PORTS,
          defaultPorts: WARP_SCAN_DEFAULT_PORTS,
          h3Ips: WARP_SCAN_H3_IPS,
          h2Subnets: WARP_SCAN_H2_SUBNETS,
          defaultSample: WARP_SCAN_DEFAULT_SAMPLE,
          maxCombos: WARP_SCAN_MAX_COMBOS,
        },
        lastScan,
      },
    });
  });

  // 生成包含所有已生成 WARP 节点的完整 mihomo 配置
  app.get('/api/warp-lab/config', requireAuth(auth), async (c) => {
    const nodes = await readWarpLabNodes(storage);
    if (nodes.length === 0) {
      return c.json(
        { success: false, error: { code: 'WARP_NO_NODES', message: '请先生成 WARP 节点' } },
        400
      );
    }
    try {
      const yaml = buildWarpLabMihomoConfig(nodes);
      return c.json({ success: true, data: { yaml, nodeCount: nodes.length } });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'WARP_CONFIG_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.post('/api/warp-lab/register', requireAuth(auth), sensitiveOpRateLimit, async (c) => {
    try {
      const account = await registerMasqueDevice(http.asFetch('version'));
      await saveWarpLabAccount(storage, account);
      await saveWarpLabNodes(storage, []);
      return c.json({ success: true, data: { account: maskWarpLabAccount(account) } });
    } catch (e) {
      return c.json({ success: false, error: { code: 'WARP_REGISTER_FAILED', message: (e as Error).message } }, 502);
    }
  });

  // 端点发现 + 存活验证（任务式：前端轮询进度，可取消）
  app.post('/api/warp-lab/scan', requireAuth(auth), async (c) => {
    const account = await readWarpLabAccount(storage);
    if (!account) {
      return c.json({ success: false, error: { code: 'WARP_NOT_REGISTERED', message: '请先注册 WARP MASQUE 设备' } }, 400);
    }
    const body = await readBody<{
      protocols?: unknown;
      ports?: unknown;
      samplePerSubnet?: unknown;
      selfcheck?: unknown;
      sni?: unknown;
    }>(c);
    const protocols = Array.isArray(body.protocols)
      ? body.protocols.filter((x): x is WarpTransport => x === 'h2' || x === 'h3')
      : undefined;
    const ports = Array.isArray(body.ports)
      ? body.ports
          .map((x) => Number(x))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535)
      : undefined;
    try {
      const job = startWarpScan(
        account,
        {
          protocols,
          ports,
          samplePerSubnet:
            typeof body.samplePerSubnet === 'number' ? body.samplePerSubnet : undefined,
          selfcheck: body.selfcheck === true,
          sni: typeof body.sni === 'string' ? body.sni : undefined,
        },
        {
          onFinish: async (finished) => {
            try {
              await storage.put(WARP_SCAN_LAST_KEY, JSON.stringify(finished));
            } catch {
              // 持久化失败不影响任务结果
            }
          },
        }
      );
      return c.json({
        success: true,
        data: { jobId: job.id, total: job.total, mode: job.mode },
      });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'WARP_SCAN_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.get('/api/warp-lab/scan/:jobId', requireAuth(auth), async (c) => {
    const job = getWarpScanJob(c.req.param('jobId') ?? '');
    if (!job) {
      return c.json(
        { success: false, error: { code: 'WARP_SCAN_NOT_FOUND', message: '任务不存在或已过期' } },
        404
      );
    }
    return c.json({ success: true, data: job });
  });

  app.post('/api/warp-lab/scan/:jobId/cancel', requireAuth(auth), async (c) => {
    const ok = cancelWarpScanJob(c.req.param('jobId') ?? '');
    if (!ok) {
      return c.json(
        { success: false, error: { code: 'WARP_SCAN_NOT_RUNNING', message: '任务不存在或已结束' } },
        404
      );
    }
    return c.json({ success: true, data: { cancelled: true } });
  });

  app.post('/api/warp-lab/generate', requireAuth(auth), async (c) => {
    const account = await readWarpLabAccount(storage);
    if (!account) {
      return c.json({ success: false, error: { code: 'WARP_NOT_REGISTERED', message: '请先注册 WARP MASQUE 设备' } }, 400);
    }
    const body = await readBody<{
      endpoints?: unknown;
      items?: unknown;
      sni?: unknown;
      h2?: unknown;
      h3?: unknown;
    }>(c);
    const sni = typeof body.sni === 'string' ? body.sni : undefined;
    try {
      let nodes: WarpLabNode[];
      if (Array.isArray(body.items)) {
        const rawItems = body.items as unknown[];
        const items = rawItems
          .filter(
            (x): x is Record<string, unknown> =>
              !!x && typeof x === 'object' && ((x as Record<string, unknown>).transport === 'h2' || (x as Record<string, unknown>).transport === 'h3')
          )
          .map((x) => ({
            server: typeof x.server === 'string' ? x.server : '',
            port: Number(x.port),
            transport: x.transport === 'h2' ? ('h2' as const) : ('h3' as const),
          }))
          .filter((x) => x.server);
        if (items.length === 0) throw new Error('至少选择一个已验证的端点');
        if (items.length > 60) throw new Error('一次最多生成 60 个节点');
        nodes = generateMasqueNodesFromItems(account, items, sni);
      } else {
        const endpoints = Array.isArray(body.endpoints)
          ? body.endpoints.filter((x): x is string => typeof x === 'string')
          : undefined;
        const h2 = body.h2 !== false;
        const h3 = body.h3 !== false;
        nodes = generateMasqueNodes(account, { endpoints, sni, h2, h3 });
      }
      await saveWarpLabNodes(storage, nodes);
      return c.json({ success: true, data: { nodes } });
    } catch (e) {
      return c.json({ success: false, error: { code: 'WARP_GENERATE_FAILED', message: (e as Error).message } }, 400);
    }
  });

  app.post('/api/warp-lab/clear', requireAuth(auth), async (c) => {
    await clearWarpLab(storage);
    try {
      await storage.delete(WARP_SCAN_LAST_KEY);
    } catch {
      // 忽略：键不存在或存储不支持删除
    }
    return c.json({ success: true, data: { cleared: true } });
  });

  // ============ 链式实验（独立模块：只读两个实验页，不写 nodes/health/settings） ============

  app.get('/api/chain-lab/status', requireAuth(auth), async (c) => {
    const status = await readChainLabStatus(storage);
    return c.json({ success: true, data: status });
  });

  app.post('/api/chain-lab/config', requireAuth(auth), async (c) => {
    const body = await readBody<{ warpId?: unknown; homeIds?: unknown }>(c);
    const warpId = typeof body.warpId === 'string' ? body.warpId : '';
    const homeIds = Array.isArray(body.homeIds)
      ? body.homeIds.filter((x): x is string => typeof x === 'string').slice(0, 300)
      : [];
    try {
      const result = await buildChainLabConfig(
        storage,
        http.asFetch('subscription'),
        warpId,
        homeIds
      );
      // 持久化节点列表（不重复存整份 yaml），刷新后仍能显示测试/复制/删除按钮
      const meta = {
        warp: result.warp,
        chains: result.chains,
        countries: result.countries,
        total: result.total,
        included: result.included,
        skipped: result.skipped,
        tlsAuth: result.tlsAuth,
        tlsCrypt: result.tlsCrypt,
      };
      await storage.put(CHAIN_LAB_LAST_CONFIG_KEY, JSON.stringify(meta));
      return c.json({ success: true, data: result });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_CONFIG_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.post('/api/chain-lab/config/clear', requireAuth(auth), async (c) => {
    try {
      await storage.delete(CHAIN_LAB_LAST_CONFIG_KEY);
      // 没有链式节点时，旧的链式测试记录也没有意义；一并清掉，
      // 避免前端回退到 lastTest.results 又把已删除节点显示出来。
      await storage.delete(CHAIN_LAB_LAST_TEST_KEY);
    } catch {
      // 忽略：键不存在
    }
    return c.json({ success: true, data: { cleared: true } });
  });

  // 测试全部 WARP 入口（下拉框显示每个入口的 ms 并排序）
  app.post('/api/chain-lab/test-entries', requireAuth(auth), async (c) => {
    try {
      const warpNodes = await readWarpLabNodes(storage);
      if (warpNodes.length === 0) throw new Error('还没有 WARP 节点，请先在 WARP 实验生成');
      if (warpNodes.length > 20) {
        throw new Error('WARP 入口超过 20 个，请先减少节点再测试');
      }
      const config = buildWarpEntriesTestConfig(warpNodes);
      const job = startChainTest(
        config,
        {
          onFinish: async (finished) => {
            try {
              await storage.put(CHAIN_LAB_LAST_ENTRY_KEY, JSON.stringify(finished));
            } catch {
              // 持久化失败不影响任务结果
            }
          },
        },
        { kind: 'warp', timeoutMs: 15000 }
      );
      return c.json({ success: true, data: { jobId: job.id, total: job.total } });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_ENTRIES_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  // 单独测试 WARP 入口
  app.post('/api/chain-lab/test-entry', requireAuth(auth), async (c) => {
    const body = await readBody<{ warpId?: unknown }>(c);
    const warpId = typeof body.warpId === 'string' ? body.warpId : '';
    try {
      const warpNodes = await readWarpLabNodes(storage);
      const node = warpNodes.find((n) => n.id === warpId);
      if (!node) throw new Error('WARP 入口不存在，请先在 WARP 实验生成节点');
      const config = buildWarpEntryTestConfig(node);
      const job = startChainTest(
        config,
        {
          onFinish: async (finished) => {
            try {
              await storage.put(CHAIN_LAB_LAST_ENTRY_KEY, JSON.stringify(finished));
            } catch {
              // 持久化失败不影响任务结果
            }
          },
        },
        { kind: 'warp', timeoutMs: 15000 }
      );
      return c.json({ success: true, data: { jobId: job.id, total: job.total } });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_ENTRY_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  // 单独测试选中的家宽出口
  app.post('/api/chain-lab/test-exits', requireAuth(auth), async (c) => {
    const body = await readBody<{ homeIds?: unknown }>(c);
    const homeIds = Array.isArray(body.homeIds)
      ? body.homeIds.filter((x): x is string => typeof x === 'string').slice(0, 20)
      : [];
    if (homeIds.length === 0) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_BAD_EXITS', message: '请选择至少一个家宽出口' } },
        400
      );
    }
    try {
      const config = await buildHomeExitTestConfig(
        storage,
        http.asFetch('subscription'),
        homeIds
      );
      const job = startChainTest(
        config,
        {
          onFinish: async (finished) => {
            try {
              await applyHomeLabTunnelResults(storage, finished.results);
              await storage.put(CHAIN_LAB_LAST_EXIT_KEY, JSON.stringify(finished));
            } catch {
              // 回写失败不影响任务结果
            }
          },
        },
        { kind: 'home', timeoutMs: 30000 }
      );
      return c.json({ success: true, data: { jobId: job.id, total: job.total } });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_EXITS_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.post('/api/chain-lab/test', requireAuth(auth), async (c) => {
    const body = await readBody<{ warpId?: unknown; homeIds?: unknown }>(c);
    const warpId = typeof body.warpId === 'string' ? body.warpId : '';
    const homeIds = Array.isArray(body.homeIds)
      ? body.homeIds.filter((x): x is string => typeof x === 'string').slice(0, 300)
      : [];
    try {
      const config = await buildChainLabConfig(
        storage,
        http.asFetch('subscription'),
        warpId,
        homeIds
      );
      const job = startChainTest(config, {
        onFinish: async (finished) => {
          try {
            let previous: ChainTestJobPublic | null = null;
            try {
              const raw = await storage.get(CHAIN_LAB_LAST_TEST_KEY);
              if (raw) previous = JSON.parse(raw) as ChainTestJobPublic;
            } catch {
              previous = null;
            }
            // 单条测试时保留其它链的旧记录，避免服务端只剩最后一次结果。
            const merged = mergeChainTestJob(previous, finished);
            await storage.put(CHAIN_LAB_LAST_TEST_KEY, JSON.stringify(merged));
          } catch {
            // 持久化失败不影响任务结果
          }
        },
      });
      return c.json({ success: true, data: { jobId: job.id, total: job.total } });
    } catch (e) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_TEST_FAILED', message: (e as Error).message } },
        400
      );
    }
  });

  app.get('/api/chain-lab/test/:jobId', requireAuth(auth), async (c) => {
    const job = getChainTestJob(c.req.param('jobId') ?? '');
    if (!job) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_TEST_NOT_FOUND', message: '任务不存在或已过期' } },
        404
      );
    }
    return c.json({ success: true, data: job });
  });

  app.post('/api/chain-lab/test/:jobId/cancel', requireAuth(auth), async (c) => {
    const ok = cancelChainTestJob(c.req.param('jobId') ?? '');
    if (!ok) {
      return c.json(
        { success: false, error: { code: 'CHAIN_LAB_TEST_NOT_RUNNING', message: '任务不存在或已结束' } },
        404
      );
    }
    return c.json({ success: true, data: { cancelled: true } });
  });

  app.post('/api/chain-lab/clear', requireAuth(auth), async (c) => {
    await Promise.all(
      [
        CHAIN_LAB_LAST_TEST_KEY,
        CHAIN_LAB_LAST_ENTRY_KEY,
        CHAIN_LAB_LAST_EXIT_KEY,
        CHAIN_LAB_LAST_CONFIG_KEY,
      ].map((key) =>
        storage.delete(key).catch(() => undefined)
      )
    );
    return c.json({ success: true, data: { cleared: true } });
  });

  // ============ Settings ============

  app.get('/api/settings', requireAuth(auth), async (c) => {
    const appName = await repos.settings.get('app_name');
    const subUpdate = await loadSubUpdateSchedule(repos.settings);
    const coreDropRaw = await repos.settings.get(CORE_DROP_LATENCY_KEY);
    const coreTestUrlsRaw = await repos.settings.get(CORE_TEST_URLS_KEY);
    const throughputSettings = await readThroughputSettings(repos.settings);
    const syncSettings = await readSyncSettings(storage);
    const syncLastPushRaw = await repos.settings.get('sync:last_push');
    const syncLastReceiveRaw = await repos.settings.get('sync:last_receive');
    const syncHistory = await readSyncHistory(storage);
    let syncLastPush: unknown = null;
    let syncLastReceive: unknown = null;
    try { syncLastPush = syncLastPushRaw ? JSON.parse(syncLastPushRaw) : null; } catch { syncLastPush = null; }
    try { syncLastReceive = syncLastReceiveRaw ? JSON.parse(syncLastReceiveRaw) : null; } catch { syncLastReceive = null; }
    let coreTestUrls: string[] = DEFAULT_CORE_TEST_URLS;
    if (coreTestUrlsRaw) {
      try {
        const p = JSON.parse(coreTestUrlsRaw);
        if (Array.isArray(p)) {
          const urls = p.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u));
          if (urls.length > 0) coreTestUrls = urls;
        }
      } catch {
        // 非法 JSON → 回退默认
      }
    }
    const raw = await readRawProxyConfig(repos.settings);
    const targets = resolveProxyTargets(raw.targets);
    return c.json({
      success: true,
      data: {
        app_name: appName ?? 'SUB-Aggregation',
        // v2.53.3：白天/夜间双间隔（sub_update_interval 保留为旧客户端兼容别名）
        sub_update_enabled: subUpdate.enabled,
        sub_update_day_interval: subUpdate.dayIntervalHours,
        sub_update_night_interval: subUpdate.nightIntervalHours,
        sub_update_day_start: subUpdate.dayStartHour,
        sub_update_day_end: subUpdate.dayEndHour,
        sub_update_timezone: subUpdate.timeZone,
        sub_update_interval: subUpdate.enabled ? subUpdate.dayIntervalHours : 0,
        core_drop_latency_ms: coreDropRaw !== null ? parseInt(coreDropRaw, 10) : DEFAULT_CORE_DROP_LATENCY_MS,
        core_test_urls: coreTestUrls,
        throughput_test_url: throughputSettings.url,
        throughput_4mb_timeout_ms: throughputSettings.stage1TimeoutMs,
        throughput_10mb_timeout_ms: throughputSettings.stage2TimeoutMs,
        sync_peer_url: syncSettings.peerUrl,
        sync_token: syncSettings.token,
        sync_auto_push: syncSettings.autoPush,
        sync_last_push: syncLastPush,
        sync_last_receive: syncLastReceive,
        sync_history: syncHistory,
        // legacy alias（旧前端/旧客户端兼容）
        node_drop_latency_ms: coreDropRaw !== null ? parseInt(coreDropRaw, 10) : DEFAULT_CORE_DROP_LATENCY_MS,
        // 只回显用户真正保存过的值（脱敏）；未保存 = 空串，前端据此显示「未配置」
        proxy_url: maskProxyUrl(raw.url) ?? '',
        proxy_targets: targets,
        proxy_bypass: raw.bypass ?? '',
        // 前端渲染用的静态元数据：5 项目标的短名 / 代价提示、bypass 预设、探测时限、内置默认
        proxy_meta: {
          targets: PROXY_TARGETS.map((key) => ({
            key,
            label: PROXY_TARGET_LABELS[key],
            hint: PROXY_TARGET_HINTS[key],
          })),
          bypassPresets: [...PROXY_BYPASS_PRESETS],
          bypassDefaults: DEFAULT_PROXY_BYPASS,
          probeTimeoutMs: PROXY_PROBE_TIMEOUT_MS,
        },
      },
    });
  });

  app.put('/api/settings', requireAuth(auth), async (c) => {
    const body = await readBody<{
      app_name?: string;
      sub_update_enabled?: boolean;
      sub_update_day_interval?: number;
      sub_update_night_interval?: number;
      /** 已废弃：白天时段固定 07:00–24:00；旧客户端仍可提交，值会被忽略 */
      sub_update_day_start?: number;
      sub_update_day_end?: number;
      sub_update_timezone?: string;
      /** legacy：旧客户端仍可写，按 0=关闭 / 1-12 沿用 / 13-24 夹到 12 迁移 */
      sub_update_interval?: number;
      node_drop_latency_ms?: number;
      core_drop_latency_ms?: number;
      core_test_urls?: unknown;
      throughput_test_url?: unknown;
      throughput_4mb_timeout_ms?: unknown;
      throughput_10mb_timeout_ms?: unknown;
      sync_peer_url?: unknown;
      sync_token?: unknown;
      sync_auto_push?: unknown;
      proxy_url?: unknown;
      proxy_targets?: unknown;
      proxy_bypass?: unknown;
    }>(c);
    if (body.app_name) {
      await repos.settings.set('app_name', body.app_name);
    }

    // ============ 订阅自动更新：白天/夜间双间隔（白天时段固定 07:00–24:00） ============
    const hasSubUpdateChange =
      body.sub_update_enabled !== undefined ||
      body.sub_update_day_interval !== undefined ||
      body.sub_update_night_interval !== undefined ||
      body.sub_update_timezone !== undefined ||
      body.sub_update_interval !== undefined;

    if (hasSubUpdateChange) {
      const current = await loadSubUpdateSchedule(repos.settings);
      const next = { ...current };

      // 旧字段优先迁移，再由新字段覆盖（旧客户端只会发这个字段）
      if (body.sub_update_interval !== undefined) {
        const h = Number(body.sub_update_interval);
        if (!Number.isInteger(h) || h < 0 || h > 24) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '自动更新间隔须为 0-24 的整数（小时，0 = 不更新）' } }, 400);
        }
        next.enabled = h !== 0;
        if (h > 0) {
          const migrated = Math.min(h, 12);
          next.dayIntervalHours = migrated;
          next.nightIntervalHours = migrated;
        }
      }

      if (body.sub_update_enabled !== undefined) {
        if (typeof body.sub_update_enabled !== 'boolean') {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'sub_update_enabled 必须是布尔值' } }, 400);
        }
        next.enabled = body.sub_update_enabled;
      }
      if (body.sub_update_day_interval !== undefined) {
        const v = Number(body.sub_update_day_interval);
        if (!Number.isInteger(v) || v < 1 || v > 12) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '白天更新间隔须为 1-12 的整数（小时）' } }, 400);
        }
        next.dayIntervalHours = v;
      }
      if (body.sub_update_night_interval !== undefined) {
        const v = Number(body.sub_update_night_interval);
        if (!Number.isInteger(v) || v < 1 || v > 12) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '夜间更新间隔须为 1-12 的整数（小时）' } }, 400);
        }
        next.nightIntervalHours = v;
      }
      if (body.sub_update_timezone !== undefined) {
        if (typeof body.sub_update_timezone !== 'string' || !body.sub_update_timezone.trim()) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '时区不能为空' } }, 400);
        }
        const tz = body.sub_update_timezone.trim();
        if (!isValidTimeZone(tz)) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: `无法识别的时区: ${tz}` } }, 400);
        }
        next.timeZone = tz;
      }
      // sub_update_day_start / sub_update_day_end 已废弃：白天时段固定 07:00–24:00，忽略旧客户端传入值。

      await repos.settings.set(SUB_UPDATE_SCHEDULE_KEYS.enabled, next.enabled ? '1' : '0');
      await repos.settings.set(SUB_UPDATE_SCHEDULE_KEYS.dayInterval, String(next.dayIntervalHours));
      await repos.settings.set(SUB_UPDATE_SCHEDULE_KEYS.nightInterval, String(next.nightIntervalHours));
      await repos.settings.set(SUB_UPDATE_SCHEDULE_KEYS.timeZone, next.timeZone);
      // 旧版本回滚/旧窗口读取仍可用；启用时写入白天间隔，关闭写 0。
      await repos.settings.set(SUB_UPDATE_SCHEDULE_KEYS.legacyInterval, next.enabled ? String(next.dayIntervalHours) : '0');
    }

    if (body.node_drop_latency_ms !== undefined) {
      // legacy：旧客户端仍可写；v2.50.0 起测速改用 core_drop_latency_ms，此值不再参与判定
      const v = Number(body.node_drop_latency_ms);
      if (!Number.isInteger(v) || v < 100 || v > 2000) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '抛弃延迟阈值须为 100-2000 的整数（毫秒）' } }, 400);
      }
      await repos.settings.set('node_drop_latency_ms', String(v));
    }
    if (body.core_drop_latency_ms !== undefined) {
      const v = Number(body.core_drop_latency_ms);
      if (!Number.isInteger(v) || v < 500 || v > 10000) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '核心延迟阈值须为 500-10000 的整数（毫秒）' } }, 400);
      }
      await repos.settings.set(CORE_DROP_LATENCY_KEY, String(v));
    }
    if (body.core_test_urls !== undefined) {
      if (!Array.isArray(body.core_test_urls)) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'core_test_urls 必须是数组' } }, 400);
      }
      const rawUrls = body.core_test_urls;
      const urls = rawUrls.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u));
      if (urls.length !== rawUrls.length || urls.length === 0 || urls.length > 5) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'core_test_urls 须为 1-5 个 http(s) URL' } }, 400);
      }
      await repos.settings.set(CORE_TEST_URLS_KEY, JSON.stringify(urls));
    }
    if (body.throughput_test_url !== undefined) {
      if (typeof body.throughput_test_url !== 'string' || !/^https?:\/\//i.test(body.throughput_test_url.trim())) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '吞吐测试地址须为 http(s) URL' } }, 400);
      }
      await repos.settings.set(THROUGHPUT_TEST_URL_KEY, body.throughput_test_url.trim());
    }
    if (body.throughput_4mb_timeout_ms !== undefined) {
      const v = Number(body.throughput_4mb_timeout_ms);
      if (!Number.isInteger(v) || v < 3000 || v > 120000) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '4MB 超时须为 3000-120000 的整数（毫秒）' } }, 400);
      }
      await repos.settings.set(THROUGHPUT_STAGE1_TIMEOUT_KEY, String(v));
    }
    if (body.throughput_10mb_timeout_ms !== undefined) {
      const v = Number(body.throughput_10mb_timeout_ms);
      if (!Number.isInteger(v) || v < 3000 || v > 180000) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '10MB 超时须为 3000-180000 的整数（毫秒）' } }, 400);
      }
      await repos.settings.set(THROUGHPUT_STAGE2_TIMEOUT_KEY, String(v));
    }
    if (body.sync_peer_url !== undefined) {
      if (typeof body.sync_peer_url !== 'string' || /\s/.test(body.sync_peer_url.trim()) || body.sync_peer_url.trim().length > 300) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '推送地址格式不对（域名或 IP，不能含空格）' } }, 400);
      }
      await repos.settings.set(SYNC_PEER_URL_KEY, body.sync_peer_url.trim());
    }
    if (body.sync_token !== undefined) {
      if (typeof body.sync_token !== 'string' || body.sync_token.trim().length > 200) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '配对哈希格式不对' } }, 400);
      }
      await repos.settings.set(SYNC_TOKEN_KEY, body.sync_token.trim());
    }
    if (body.sync_auto_push !== undefined) {
      await repos.settings.set(SYNC_AUTO_PUSH_KEY, body.sync_auto_push ? '1' : '0');
    }

    // ============ 网络代理（v2.46.0：地址 + 5 项目标策略 + bypass） ============
    let urlChanged = false;

    if (body.proxy_url !== undefined) {
      if (typeof body.proxy_url !== 'string') {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'proxy_url 必须是字符串' } }, 400);
      }
      const existing = await repos.settings.get(PROXY_SETTING_KEYS.url);
      let merged: string;
      try {
        merged = mergeMaskedProxyUrl(existing, body.proxy_url);
      } catch (e) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: (e as Error).message } }, 400);
      }
      if (merged && !isValidProxyUrl(merged)) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: '代理地址须为 http:// 或 https:// 开头的合法 URL' } }, 400);
      }
      await repos.settings.set(PROXY_SETTING_KEYS.url, merged);
      urlChanged = true;
    }

    if (body.proxy_targets !== undefined) {
      const incoming = body.proxy_targets;
      if (typeof incoming !== 'object' || incoming === null || Array.isArray(incoming)) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'proxy_targets 必须是以目标名为键的对象' } }, 400);
      }
      const patch: Partial<Record<ProxyTarget, ProxyTargetMode>> = {};
      for (const [key, value] of Object.entries(incoming as Record<string, unknown>)) {
        if (!(PROXY_TARGETS as readonly string[]).includes(key)) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: `proxy_targets 含未知目标：${key}` } }, 400);
        }
        if (!isProxyTargetMode(value)) {
          return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: `目标 ${key} 的策略须为 auto / on / off` } }, 400);
        }
        patch[key as ProxyTarget] = value;
      }
      // 允许只提交改动的项：与已存值合并后再整体落盘
      const stored = parseProxyTargets(await repos.settings.get(PROXY_SETTING_KEYS.targets));
      const merged = resolveProxyTargets({ ...(stored ?? {}), ...patch });
      await repos.settings.set(PROXY_SETTING_KEYS.targets, serializeProxyTargets(merged));
    }

    if (body.proxy_bypass !== undefined) {
      if (typeof body.proxy_bypass !== 'string' || body.proxy_bypass.length > 2048) {
        return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'proxy_bypass 必须是长度不超过 2048 的字符串' } }, 400);
      }
      await repos.settings.set(PROXY_SETTING_KEYS.bypass, splitList(body.proxy_bypass).join(','));
    }

    // 地址变了才需要重建连接池；targets / bypass 每次请求都会重读配置
    if (urlChanged) {
      resetHttpAgents();
    }

    return c.json({ success: true });
  });

  // 测试代理连通性：固定目标，禁止任意 URL（避免 SSRF）
  app.post('/api/proxy/test', requireAuth(auth), sensitiveOpRateLimit, async (c) => {
    const result = await http.testProxy();
    return c.json({ success: true, data: result });
  });


  // 获取当前用户名
  app.get('/api/auth/username', requireAuth(auth), async (c) => {
    const username = await auth.getUsername();
    return c.json({ success: true, data: { username } });
  });

  // 修改用户名（需当前密码）
  app.post('/api/auth/username', requireAuth(auth), sensitiveOpRateLimit, async (c) => {
    const body = await readBody<{ currentPassword?: string; newUsername?: string }>(c);
    if (!body.currentPassword || !body.newUsername) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'currentPassword 和 newUsername 必填' } }, 400);
    }
    const ok = await auth.setUsername(body.currentPassword, body.newUsername);
    if (!ok) {
      return c.json({ success: false, error: { code: 'CHANGE_FAILED', message: '密码错误或用户名不合法（2-32位字母数字_-）' } }, 400);
    }
    return c.json({ success: true });
  });

  // 修改密码（需旧密码；成功后建议前端重新登录）
  app.post('/api/auth/password', requireAuth(auth), sensitiveOpRateLimit, async (c) => {
    const body = await readBody<{ currentPassword?: string; newPassword?: string }>(c);
    if (!body.currentPassword || !body.newPassword) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'currentPassword 和 newPassword 必填' } }, 400);
    }
    const ok = await auth.changePassword(body.currentPassword, body.newPassword);
    if (!ok) {
      return c.json({ success: false, error: { code: 'CHANGE_FAILED', message: '旧密码错误或新密码不足6位' } }, 400);
    }
    // 吊销当前 session，强制重新登录
    const token = getToken(c);
    if (token) await auth.logout(token);
    c.header('Set-Cookie', createClearCookie(isHttpsRequest(c)));
    return c.json({ success: true, data: { relogin: true } });
  });

  // ============ Operation Log API (v2.32) ============
  app.get('/api/operation-log', requireAuth(auth), async (c) => {
    const limit = Math.min(Number(c.req.query('limit') || 50), 200);
    const { getOperationLogs } = await import('@/services/operation-log.service');
    const logs = await getOperationLogs(storage, limit);
    return c.json({ success: true, data: logs });
  });

  app.delete('/api/operation-log', requireAuth(auth), async (c) => {
    const { clearOperationLogs } = await import('@/services/operation-log.service');
    await clearOperationLogs(storage);
    return c.json({ success: true });
  });

  // ============ Nodes Health API (v2.32) ============
  app.get('/api/nodes/health', requireAuth(auth), async (c) => {
    const fingerprint = c.req.query('fingerprint');
    const { getNodeHealthHistory, getAllNodeHealth } = await import('@/services/node-probe.service');
    if (fingerprint) {
      const history = await getNodeHealthHistory(fingerprint, storage);
      return c.json({ success: true, data: history });
    }
    const health = await getAllNodeHealth(storage);
    return c.json({ success: true, data: health });
  });

  // 单节点测速（闪电按钮）：只跑一个节点，避免全量测速的资源开销
  app.post('/api/nodes/probe/one', requireAuth(auth), async (c) => {
    const body = await readBody<{ fingerprint?: string }>(c);
    if (!body.fingerprint) {
      return c.json({ success: false, error: { code: 'INVALID_PARAMETER', message: 'fingerprint is required' } }, 400);
    }
    const { probeAllNodes, isProbeBusy } = await import('@/services/node-probe.service');
    // v2.54.0：有测速在跑时立即返回 409，不再排在整轮全量测速后面等到 40s 超时
    if (isProbeBusy()) {
      return c.json({ success: false, error: { code: 'PROBE_BUSY', message: '测速进行中，请稍候再试' } }, 409);
    }
    const nodes = deduplicateNodes((await repos.nodes.getAll()).filter((n) => !n.removed_at));
    const node = nodes.find((n) => nodeFingerprint(n) === body.fingerprint);
    if (!node) {
      return c.json({ success: false, error: { code: 'NOT_FOUND', message: '节点不存在' } }, 404);
    }
    try {
      const { results } = await probeAllNodes([node], storage, undefined, { full: true, skipMemo: true });
      const r = results[0];
      return c.json({
        success: true,
        data: {
          fingerprint: body.fingerprint,
          status: r?.status ?? 'unknown',
          latency: r?.tcpLatency ?? null,
          error: r?.error ?? null,
        },
      });
    } catch (e) {
      return c.json({ success: false, error: { code: 'PROBE_FAILED', message: (e as Error).message } }, 500);
    }
  });

  // v2.54.0：手动全量测速改为后台任务。
  // 旧实现把 463 节点约 4.4 分钟的测速同步 await 在 HTTP 请求里，前端 180s 超时判失败，
  // 且重复点击会在服务端再排一轮完整测速。现在立即返回 job，前端轮询 /api/nodes/probe/status。
  app.post('/api/nodes/probe', requireAuth(auth), async (c) => {
    try {
      const { startProbeJob } = await import('@/services/node-probe.service');
      const nodes = deduplicateNodes((await repos.nodes.getAll()).filter((n) => !n.removed_at));
      const { started, job } = startProbeJob(nodes, storage);
      return c.json({ success: true, data: { started, job } });
    } catch (e) {
      return c.json({ success: false, error: { code: 'PROBE_FAILED', message: (e as Error).message } }, 500);
    }
  });

  // 测速任务状态/结果（前端 1s 轮询）
  app.get('/api/nodes/probe/status', requireAuth(auth), async (c) => {
    const { getProbeJob } = await import('@/services/node-probe.service');
    return c.json({ success: true, data: { job: getProbeJob() } });
  });

  // ============ v2.55.4 实例同步（推送 VPS / 接收结果） ============
  app.post('/api/sync/ingest', async (c) => {
    const stored = (await repos.settings.get(SYNC_TOKEN_KEY) || '').trim();
    if (!stored) {
      return c.json({ success: false, error: { code: 'SYNC_DISABLED', message: '未配置配对哈希，已禁用同步' } }, 403);
    }
    const token = c.req.header('x-sync-token') || '';
    if (!verifySyncToken(token, stored)) {
      logWarn('sync', '拒绝同步请求：配对哈希不匹配');
      return c.json({ success: false, error: { code: 'SYNC_UNAUTHORIZED', message: '配对哈希不匹配' } }, 401);
    }
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, 'utf8') > SYNC_MAX_PAYLOAD_BYTES) {
      return c.json({ success: false, error: { code: 'SYNC_TOO_LARGE', message: '同步数据过大' } }, 413);
    }
    try {
      const payload = JSON.parse(raw);
      const result = await mergeSyncPayload(storage, payload);
      return c.json({ success: true, data: result });
    } catch (e) {
      const msg = (e as Error).message || '同步数据非法';
      try {
        await appendSyncHistory(storage, { type: 'receive', timestamp: Date.now(), ok: false, nodes: 0, error: msg });
      } catch { /* ignore */ }
      logWarn('sync', '同步数据解析/合并失败', { error: msg });
      return c.json({ success: false, error: { code: 'SYNC_INVALID', message: msg } }, 400);
    }
  });

  app.post('/api/sync/token', requireAuth(auth), async (c) => {
    return c.json({ success: true, data: { token: generateSyncToken() } });
  });

  app.post('/api/sync/push', requireAuth(auth), async (c) => {
    try {
      const result = await pushSyncResults(storage);
      return c.json({ success: true, data: result });
    } catch (e) {
      return c.json({ success: false, error: { code: 'SYNC_PUSH_FAILED', message: (e as Error).message } }, 502);
    }
  });

  // v2.55：吞吐筛选后台任务（4MB -> 10MB 串行，只测当前候选节点）
  app.post('/api/nodes/throughput-probe', requireAuth(auth), async (c) => {
    try {
      const nodes = await config.getNodes();
      const named = await config.autoNamed(nodes);
      const allowCountries = new Set(await config.getOutputCountries());
      const locked = new Set(await config.getLockedNodes());
      const candidates = named.filter((n) => {
        const fp = nodeFingerprint(n);
        if (locked.has(fp)) return true;
        if (allowCountries.size === 0) return true;
        if (n.protocol === 'masque') return false;
        const code = (n.metadata?.country || '').toUpperCase();
        return !!code && allowCountries.has(code);
      });
      // 7 天内已通过的节点跳过硬吞吐测试，只测新增/过期/此前失败的节点
      const passedFresh = await getFreshThroughputPassedFingerprints(storage);
      const toTest = candidates.filter((n) => !passedFresh.has(nodeFingerprint(n)));
      const skipped = candidates.length - toTest.length;
      if (toTest.length === 0) {
        return c.json({
          success: true,
          data: {
            started: false,
            skipped,
            candidates: candidates.length,
            job: getThroughputJob(),
            message: '候选节点均已在 7 天内通过吞吐筛选，本次无需重测',
          },
        });
      }
      const { started, job } = startThroughputJob(toTest, storage, { skipped });
      return c.json({ success: true, data: { started, skipped, candidates: candidates.length, job } });
    } catch (e) {
      return c.json({ success: false, error: { code: 'THROUGHPUT_PROBE_FAILED', message: (e as Error).message } }, 500);
    }
  });

  app.get('/api/nodes/throughput-probe/status', requireAuth(auth), async (c) => {
    return c.json({
      success: true,
      data: {
        job: getThroughputJob(),
        summary: await getStoredThroughputSummary(storage),
      },
    });
  });

  app.get('/api/nodes/throughput-probe/candidates', requireAuth(auth), async (c) => {
    try {
      const nodes = await config.getNodes();
      const named = await config.autoNamed(nodes);
      const allowCountries = new Set(await config.getOutputCountries());
      const locked = new Set(await config.getLockedNodes());
      const candidates = named.filter((n) => {
        const fp = nodeFingerprint(n);
        if (locked.has(fp)) return true;
        if (allowCountries.size === 0) return true;
        if (n.protocol === 'masque') return false;
        const code = (n.metadata?.country || '').toUpperCase();
        return !!code && allowCountries.has(code);
      });
      const passedFresh = await getFreshThroughputPassedFingerprints(storage);
      const toTest = candidates.filter((n) => !passedFresh.has(nodeFingerprint(n)));
      return c.json({
        success: true,
        data: {
          count: candidates.length,
          skipped: candidates.length - toTest.length,
          toTest: toTest.length,
        },
      });
    } catch (e) {
      return c.json({ success: false, error: { code: 'THROUGHPUT_CANDIDATES_FAILED', message: (e as Error).message } }, 500);
    }
  });

  // ============ 根路径（前端由 static 服务，后续实现） ============

  app.notFound((c) =>
    c.json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
  );

  return app;
}
