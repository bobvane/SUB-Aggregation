/**
 * 配置输出服务
 * TASK 5.3 - Subscription Endpoint
 * 支持：节点启用状态过滤（disabled_nodes 存储于 KV Settings）
 * v2.32: 配置快照缓存 + 智能重命名 + 死节点过滤
 */

import { Node, nodeFingerprint } from '@/models/node';
import { Repositories } from '@/storage/kv';
import { generateMihomoConfig } from '@/generator/mihomo';
import { generateSingboxConfig } from '@/generator/singbox';
import { generateBase64Config } from '@/generator/base64-generator';
import { nodeToUrl } from '@/generator/node-to-url';
import { MetaCubeXRule, RULE_GROUPS, CustomRule, mergeCustomRules, findRuleInGroups } from '@/data/metacubex-rules';
import { createIpGeoResolver, prewarmIpGeo, PrewarmResult, filterUnlocatedServers, countUnlocatedGeo } from './ip-geo.service';
import { CORE_DROP_LATENCY_KEY, DEFAULT_CORE_DROP_LATENCY_MS } from './core-probe.service';
import { deduplicateNodes } from '@/parser';
import { createSnapshotCache } from './config-cache.service';
import { createOperationLog } from './operation-log.service';
import { KVStorage } from '@/storage/kv';
import { COUNTRIES, countryFlag, countryDisplayName } from '@/data/country-codes';
import { getAllNodeHealth, nodeLatencyMs, type NodeHealthLatest } from './node-probe.service';
import { getFreshThroughputState } from './throughput-probe.service';
import { logInfo } from './app-logger.service';
import type { FetchFn } from '@/engine/http-client';

/** 协议 → 配置显示名（与前端 displayProtocol 一致） */
const PROTOCOL_LABELS: Record<Node['protocol'], string> = {
  vless: 'VLESS', vmess: 'VMESS', trojan: 'Trojan', ss: 'Shadowsocks', ssr: 'ShadowsocksR',
  hysteria2: 'Hysteria2', tuic: 'TUIC', wireguard: 'WireGuard', anytls: 'AnyTLS',
  masque: 'MASQUE',
};

/** 地理显示名（"🇭🇰 香港"，即 ip-geo 缓存存的值）→ ISO 码（逆向查表） */
const DISPLAY_TO_CODE: Record<string, string> = {};
for (const code of Object.keys(COUNTRIES)) {
  const d = countryDisplayName(code);
  if (d) DISPLAY_TO_CODE[d] = code;
}

/**
 * 自动命名（v2.36 起不含延迟：延迟每次都变，写进名字会让客户端把节点当新节点）
 * - 格式：🇭🇰 HK-01（无国家信息时降级为 VLESS-01）
 * - 旗帜 + 国家码：来自 ip-geo 缓存（复用地理分组同一数据源）
 * - 序号按国家内固定顺序（锁定优先、指纹排序）编号，不随延迟变化
 * - metadata.country 仍写二字码，供列表页排序、Mihomo 地理分组与 ip-geo 反查使用；
 *   groupNodesByGeo() 走纯 IP 定位，不解析节点名，因此改名不影响地区分组
 */
async function smartRename(
  nodes: Node[],
  ipGeoResolver: (server: string) => Promise<string | null>,
  lockedFingerprints: Set<string> = new Set()
): Promise<void> {
  const geoCache = new Map<string, string | null>();
  const countries: string[] = new Array(nodes.length);

  // 1) 解析每个节点的国家（同一 server 只查一次）
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    // v2.50.5：masque 的 server 是 Cloudflare anycast 入口，不是出口。
    // 用入口 IP 查国家会得到错误结果；真正的出口国家需要连上隧道后读取，
    // 方案待定，因此这里先不写 country（节点名降级为 MASQUE-01）。
    if (n.protocol === 'masque') {
      countries[i] = '';
      continue;
    }
    if (!geoCache.has(n.server)) {
      geoCache.set(n.server, ipGeoResolver ? await ipGeoResolver(n.server) : null);
    }
    const geoName = geoCache.get(n.server);
    const country = geoName ? DISPLAY_TO_CODE[geoName] || '' : '';
    countries[i] = country;
    if (country) n.metadata = { ...n.metadata, country };
  }

  // 2) 按国家分组、组内按 server:port:protocol 排序后编号。
  //    旧实现用过滤后的全局数组下标，节点增删/抛弃变化会让所有名字整体重编号，
  //    客户端会因此把同一节点当成新节点。改为「每个国家独立序号」后，
  //    新增/移除其他国家的节点不会改变本组名字。
  const groups = new Map<string, number[]>();
  for (let i = 0; i < nodes.length; i++) {
    const key = countries[i] || '';
    const list = groups.get(key);
    if (list) list.push(i);
    else groups.set(key, [i]);
  }

  const numbers: number[] = new Array(nodes.length);
  for (const indexes of groups.values()) {
    indexes.sort((a, b) => {
      // 锁定节点优先拿小号（用户 2026-10-28：锁定的排前面）
      const la = lockedFingerprints.has(nodeFingerprint(nodes[a])) ? 0 : 1;
      const lb = lockedFingerprints.has(nodeFingerprint(nodes[b])) ? 0 : 1;
      if (la !== lb) return la - lb;
      const fa = nodeFingerprint(nodes[a]);
      const fb = nodeFingerprint(nodes[b]);
      if (fa !== fb) return fa < fb ? -1 : 1;
      // 同指纹（理论上已去重）时用原始名兜底，保证排序确定
      const na = nodes[a].metadata?.originalName ?? '';
      const nb = nodes[b].metadata?.originalName ?? '';
      return na < nb ? -1 : na > nb ? 1 : 0;
    });
    indexes.forEach((nodeIndex, position) => {
      numbers[nodeIndex] = position + 1;
    });
  }

  // 3) 保持原数组顺序输出，只替换名称
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const country = countries[i];
    const flag = country ? countryFlag(country) : '';
    const proto = PROTOCOL_LABELS[n.protocol] || n.protocol;
    // v2.50.2：统一为「国旗 + 国家码-序号」（如 🇭🇰 HK-01）；无国家信息时用协议名兜底。
    // 序号按国家内固定顺序（锁定优先、指纹排序）编号，不随延迟变化，避免客户端把节点当新节点。
    const head = country ? `${flag} ${country}` : proto;
    n.name = `${head}-${String(numbers[i]).padStart(2, '0')}`;
  }
}

/** node 名 → 健康得分（地理组内排序用，未知分返回 undefined 靠后）。
 *  v2.54.0：先用 Map 建索引，避免在排序比较器里做 O(n) 的 nodes.find（463 节点约 2M 次比较）。 */
function buildScoreOf(
  nodes: Node[],
  healthByFp: Map<string, NodeHealthLatest>
): (name: string) => number | undefined {
  const byName = new Map<string, number>();
  for (const n of nodes) {
    const h = healthByFp.get(nodeFingerprint(n));
    if (h) byName.set(n.name, h.score);
  }
  return (name: string) => byName.get(name);
}

/**
 * 输出国家组过滤（必须在 smartRename 之后调用：此时 metadata.country 才有值）。
 * - allow 为空 = 不过滤（保留全部）。
 * - 锁定节点强制保留（沿用 locked 最高优先级）。
 * - 未识别国家的节点按约定排除。
 */
function isCountryAllowed(node: Node, allow: Set<string>, locked: Set<string>): boolean {
  if (allow.size === 0) return true;
  if (locked.has(nodeFingerprint(node))) return true;
  // v2.50.8：masque 不做国家码；未锁定时不参与国家组过滤（一律排除）
  if (node.protocol === 'masque') return false;
  const code = (node.metadata?.country || '').toUpperCase();
  return !!code && allow.has(code);
}

export type OutputFormat =
  | 'mihomo'
  | 'singbox'
  | 'v2ray'
  | 'v2rayn'
  | 'nekoray'
  | 'shadowrocket';

export interface OutputResult {
  content: string;
  contentType: string;
  filename: string;
}

export interface ConfigService {
  generate(format: OutputFormat): Promise<string>;
  generateOutput(format: OutputFormat): Promise<OutputResult>;
  getNodes(): Promise<Node[]>;
  /** 自动命名后的节点（展示用：与配置输出同一套命名，不改动库中原始名） */
  autoNamed(nodes: Node[]): Promise<Node[]>;
  /** 获取禁用的节点指纹列表 */
  getDisabledNodes(): Promise<string[]>;
  /**
   * 系统抛弃的节点指纹，不输出到配置但保留记录继续测活。两条独立规则：
   * ① 健康状态机确认失效（连续失败 ≥3 轮 → statusMachine='disabled'）；
   * ② 慢节点阈值（延迟 > node_drop_latency_ms，100–2000，默认 2000）。
   * 规则②只做筛选，不改健康状态、不写历史（详见实现处注释）。
   */
  getDroppedNodes(): Promise<string[]>;
  /**
   * 清理「已退出有效节点池」节点的最新健康快照，并清除超过 30 天的健康历史。
   *
   * 背景：health:hist 有 30 天 TTL，但 health:latest 从无清理机制。
   * 节点被订阅移除或标记 removed_at 墓碑后，其 latest 快照会永久残留，导致：
   *  ① getDroppedNodes() 返回无对应节点的幽灵指纹；
   *  ② 同一指纹重新加入时，沿用旧 statusMachine/score 直至首轮探测覆盖。
   *
   * 有效节点池口径（**与 getNodes() 的配置输出口径不同，此处按数据生命周期判定**）：
   *  · 用 getAll(true) 取得**含停用订阅**的全部节点 —— 订阅仅是停用而非删除，
   *    其节点数据仍在库中，重启/重新启用后立刻可用，因此**不得**清理其快照；
   *  · 排除 removed_at 墓碑节点 —— 它们已不参与任何配置输出，属可清理对象。
   *
   * 安全机制：
   *  · 节点池读取失败 / 解析异常 → 直接跳过本轮，**不删除任何快照**（宁可不清理，不可误删）；
   *  · 幂等：重复执行结果一致；
   *  · 历史记录按时间戳清理 30 天以前的数据，包含已退出节点留下的孤儿记录。
   */
  cleanupOrphanedHealthSnapshots(): Promise<{ scanned: number; removed: number; skipped: boolean }>;
  /** 设置禁用的节点指纹列表 */
  setDisabledNodes(fingerprints: string[]): Promise<void>;
  /** 获取锁定的节点指纹列表（v2.36.9：锁定节点无视测活/延迟/禁用，强制进配置） */
  getLockedNodes(): Promise<string[]>;
  /** 设置锁定的节点指纹列表 */
  setLockedNodes(fingerprints: string[]): Promise<void>;
  /**
   * 输出国家组（自由多选，ISO 3166-1 alpha-2 大写码）。
   * - 非空 = 白名单生效：仅这些国家进入输出配置；未识别国家的节点按约定排除。
   * - 空数组 = 不过滤（保留全部），避免误清空导致节点全被删。
   */
  getOutputCountries(): Promise<string[]>;
  /** 设置输出国家组（自动去重、大写、过滤非法码） */
  setOutputCountries(codes: string[]): Promise<void>;
  /** 获取用户勾选的规则 id 列表 */
  getSelectedRuleIds(): Promise<string[]>;
  /** 设置用户勾选的规则 id 列表 */
  setSelectedRuleIds(ids: string[]): Promise<void>;
  /** 获取整组取消的规则大类 key 列表（v2.27.0 锁死模型：内置规则只能整组开关） */
  getDisabledGroupKeys(): Promise<string[]>;
  /** 设置整组取消的规则大类 key 列表 */
  setDisabledGroupKeys(keys: string[]): Promise<void>;
  /** 获取用户勾选的完整规则对象列表（由 id 解析自 RULE_GROUPS） */
  getSelectedRules(): Promise<MetaCubeXRule[]>;
  /** 获取自定义规则列表 */
  getCustomRules(): Promise<CustomRule[]>;
  /** 添加/更新一条自定义规则 */
  upsertCustomRule(rule: CustomRule): Promise<void>;
  /** 删除一条自定义规则（按 id） */
  deleteCustomRule(id: string): Promise<void>;
  /** 获取合并自定义规则后的完整分组（供 /api/rules/groups 返回） */
  getMergedGroups(): Promise<(typeof RULE_GROUPS)[number][]>;
  // ============ 节点名清洗规则（v2.35 已废弃，改为生成时自动命名） ============

  /** 主动预填充：批量合并查询一批 server 的 IP 归属地并写入缓存（查询与配置生成解耦） */
  prewarmGeo(servers: string[]): Promise<PrewarmResult>;
  /** 返回一批 server 中「未识别国家码」的（纯读缓存，不触发外网查询，口径与 resolver 一致） */
  getUnlocatedServers(servers: string[]): Promise<string[]>;
  /** 统计一批 server 中「未识别国家码」的数量（纯读缓存） */
  countUnlocatedGeo(servers: string[]): Promise<number>;
  /** v2.32: 主动清除配置快照缓存(测试/订阅状态变更时调用) */
  resetCache(): Promise<void>;
  /**
   * v2.38.6：输出配置状态（全部来自真实数据，不做推算）。
   * - dataVersion：当前 config_version（数据版本）
   * - snapshot：mihomo 当前版本快照；null = 尚未生成或已失效
   * - stale：快照缺失或版本落后 → 下次请求会重新生成
   * - nodes.inOutput：与 getNodes() 完全同口径的“真正进配置”节点数
   * - nodes.excluded：按**互斥**原因分类（同一节点只计一次，顺序：停用订阅 → 锁定豁免 → removed → 禁用 → 抛弃）
   */
  outputStatus(): Promise<OutputStatus>;
}

/** 输出配置状态（v2.38.6） */
export interface OutputStatus {
  dataVersion: number;
  snapshot: { version: number; generatedAt: number } | null;
  stale: boolean;
  lastGeneratedAt: number | null;
  nodes: {
    /** 去重后的全部节点数（含停用订阅） */
    ingested: number;
    /** 真正进入输出配置的节点数 */
    inOutput: number;
    /** 进配置的节点里被「锁定」豁免的节点数 */
    locked: number;
    /** 进配置的节点覆盖的地区（国家码）数量 */
    regions: number;
    /** 被排除的节点数，按互斥原因分类 */
    excluded: {
      subscriptionDisabled: number;
      removed: number;
      disabled: number;
      dropped: number;
      /** 所在国家不在输出国家组白名单内（含未识别国家） */
      country: number;
      /** 吞吐筛选（4MB/10MB）未通过 */
      throughput: number;
    };
  };
}

const FORMAT_META: Record<OutputFormat, { contentType: string; filename: string }> = {
  mihomo: { contentType: 'text/yaml; charset=utf-8', filename: 'mihomo.yaml' },
  singbox: { contentType: 'application/json; charset=utf-8', filename: 'sing-box.json' },
  v2ray: { contentType: 'text/plain; charset=utf-8', filename: 'v2ray.txt' },
  v2rayn: { contentType: 'text/plain; charset=utf-8', filename: 'v2rayn.txt' },
  nekoray: { contentType: 'text/plain; charset=utf-8', filename: 'nekoray.txt' },
  shadowrocket: { contentType: 'text/plain; charset=utf-8', filename: 'shadowrocket.txt' },
};

const DISABLED_NODES_KEY = 'disabled_nodes';
const LOCKED_NODES_KEY = 'locked_nodes';
/** 输出国家组白名单：KV 键名（JSON 数组，ISO alpha-2 大写码） */
const OUTPUT_COUNTRIES_KEY = 'output_countries';
/** 核心延迟抛弃阈值兜底值（毫秒）。缺省/非法/越界一律回退到这里 */
export const DEFAULT_NODE_DROP_LATENCY_MS = DEFAULT_CORE_DROP_LATENCY_MS;

/**
 * 读取核心延迟抛弃阈值（毫秒）。
 * v2.50.0 起测速改为 mihomo 核心 HTTP 延迟，阈值范围放宽到 500–10000ms，默认 3000ms。
 * 缺失 / 非数字 / 越界 → 回退默认值，不静默返回 0。
 */
export async function readDropLatencyMs(repos: Pick<Repositories, 'settings'>): Promise<number> {
  const raw = await repos.settings.get(CORE_DROP_LATENCY_KEY);
  if (raw === null || raw === undefined) return DEFAULT_CORE_DROP_LATENCY_MS;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 500 || v > 10000) return DEFAULT_CORE_DROP_LATENCY_MS;
  return v;
}

/**
 * 由健康快照 + 阈值计算「已抛弃」指纹（v2.54.0 抽成纯函数）。
 * /api/nodes、dashboard 等调用方可以一次 getAllNodeHealth 复用同一份快照，不再各自重复扫描。
 */
export function droppedFingerprintsFromHealth(
  health: NodeHealthLatest[],
  thresholdMs: number
): string[] {
  const dropped: string[] = [];
  for (const h of health) {
    // 规则①：状态机确认失效（连续失败 ≥3 轮）
    if (h.statusMachine === 'disabled') {
      dropped.push(h.fingerprint);
      continue;
    }
    // 规则②：慢节点阈值（独立筛选，不触碰健康状态）
    const latency = nodeLatencyMs(h);
    if (latency !== null && latency > thresholdMs) dropped.push(h.fingerprint);
  }
  return dropped;
}
const SELECTED_RULES_KEY = 'selected_rules';
const CUSTOM_RULES_KEY = 'custom_rules';
const DISABLED_GROUPS_KEY = 'disabled_groups';

export function createConfigService(repos: Repositories, kv: KVStorage, geoFetch: FetchFn = fetch): ConfigService {
  const snapshotCache = createSnapshotCache(kv);
  const opLog = createOperationLog(kv);

  return {

    async getDisabledNodes(): Promise<string[]> {
      const raw = await repos.settings.get(DISABLED_NODES_KEY);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },

    async setDisabledNodes(fingerprints: string[]): Promise<void> {
      const unique = [...new Set(fingerprints)];
      await repos.settings.set(DISABLED_NODES_KEY, JSON.stringify(unique));
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`手动禁用 ${unique.length} 个节点`);
    },

    async getLockedNodes(): Promise<string[]> {
      const raw = await repos.settings.get(LOCKED_NODES_KEY);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },

    async setLockedNodes(fingerprints: string[]): Promise<void> {
      const unique = [...new Set(fingerprints)];
      await repos.settings.set(LOCKED_NODES_KEY, JSON.stringify(unique));
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`锁定 ${unique.length} 个节点（强制进配置）`);
    },

    async getOutputCountries(): Promise<string[]> {
      const raw = await repos.settings.get(OUTPUT_COUNTRIES_KEY);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const valid = new Set(Object.keys(COUNTRIES));
        return [...new Set(
          parsed
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.toUpperCase())
            .filter((x) => valid.has(x))
        )];
      } catch {
        return [];
      }
    },

    async setOutputCountries(codes: string[]): Promise<void> {
      const valid = new Set(Object.keys(COUNTRIES));
      const unique = [...new Set(
        (Array.isArray(codes) ? codes : [])
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.toUpperCase())
          .filter((x) => valid.has(x))
      )];
      await repos.settings.set(OUTPUT_COUNTRIES_KEY, JSON.stringify(unique));
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(
        unique.length > 0
          ? `更新输出国家组（${unique.length} 个地区）`
          : '清空输出国家组（不过滤，保留全部）'
      );
    },

    async getSelectedRuleIds(): Promise<string[]> {
      const raw = await repos.settings.get(SELECTED_RULES_KEY);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },

    async setSelectedRuleIds(ids: string[]): Promise<void> {
      const unique = [...new Set(ids)];
      await repos.settings.set(SELECTED_RULES_KEY, JSON.stringify(unique));
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`更新规则选择，共 ${unique.length} 个规则`);
    },

    async getDisabledGroupKeys(): Promise<string[]> {
      const raw = await repos.settings.get(DISABLED_GROUPS_KEY);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },

    async setDisabledGroupKeys(keys: string[]): Promise<void> {
      const unique = [...new Set(keys)];
      await repos.settings.set(DISABLED_GROUPS_KEY, JSON.stringify(unique));
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`更新禁用分组，共 ${unique.length} 个分组`);
    },

    async getSelectedRules(): Promise<MetaCubeXRule[]> {
      const ids = await this.getSelectedRuleIds();
      const groups = await this.getMergedGroups();
      // 自动注入 native 固定规则：即使未勾选也要输出（承重墙）
      const fixedNativeIds = new Set(
        groups.flatMap(g => g.items.filter(it => it.fixed && it.native).map(it => it.id))
      );
      const mergedIds = [...new Set([...ids, ...fixedNativeIds])];
      return mergedIds
        .map((id) => findRuleInGroups(groups, id))
        .filter((r): r is MetaCubeXRule => r !== undefined);
    },

    async getCustomRules(): Promise<CustomRule[]> {
      const raw = await repos.settings.get(CUSTOM_RULES_KEY);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed as CustomRule[] : [];
      } catch {
        return [];
      }
    },

    async upsertCustomRule(rule: CustomRule): Promise<void> {
      const rules = await this.getCustomRules();
      const idx = rules.findIndex((r) => r.id === rule.id);
      const item: CustomRule = { ...rule, createdAt: rule.createdAt ?? Date.now() };
      if (idx >= 0) rules[idx] = item;
      else rules.push(item);
      await repos.settings.set(CUSTOM_RULES_KEY, JSON.stringify(rules));
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`添加/更新自定义规则 ${rule.id}`);
    },

    async deleteCustomRule(id: string): Promise<void> {
      const rules = await this.getCustomRules();
      const filtered = rules.filter((r) => r.id !== id);
      await repos.settings.set(CUSTOM_RULES_KEY, JSON.stringify(filtered));
      // 同时从勾选集合中移除
      const selected = await this.getSelectedRuleIds();
      if (selected.includes(id)) {
        await this.setSelectedRuleIds(selected.filter((s) => s !== id));
      }
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`删除自定义规则 ${id}`);
    },

    async getMergedGroups() {
      const custom = await this.getCustomRules();
      return mergeCustomRules(custom);
    },

    // ============ 节点名清洗规则（v2.35 已废弃：改为生成时自动命名 smartRename） ============

    async prewarmGeo(servers: string[]): Promise<PrewarmResult> {
      return prewarmIpGeo(
        servers,
        { get: (k) => repos.settings.get(k), set: (k, v, ttl) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined) },
        geoFetch,
      );
    },

    async getUnlocatedServers(servers: string[]): Promise<string[]> {
      return filterUnlocatedServers(
        servers,
        { get: (k) => repos.settings.get(k), set: (k, v, ttl) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined) },
      );
    },

    async countUnlocatedGeo(servers: string[]): Promise<number> {
      return countUnlocatedGeo(
        servers,
        { get: (k) => repos.settings.get(k), set: (k, v, ttl) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined) },
      );
    },

    async getNodes(): Promise<Node[]> {
      // 去重：按 server:port:protocol 三项指纹，合并多订阅重复节点
      // （getAll() 已排除停用订阅的节点 —— 用户 2026-09-24）
      const all = deduplicateNodes(await repos.nodes.getAll());
      // 过滤：手动禁用 + 熔断抛弃 + removed（v2.36.9：锁定节点全部豁免，强制进配置）
      const disabled = new Set(await this.getDisabledNodes());
      const dropped = new Set(await this.getDroppedNodes());
      const locked = new Set(await this.getLockedNodes());
      return all.filter((n) => {
        const fp = nodeFingerprint(n);
        if (locked.has(fp)) return true;
        if (disabled.has(fp)) return false;
        if (dropped.has(fp)) return false;
        if (n.removed_at) return false;
        // v2.50.0：所有协议（含 Hysteria2/TUIC/WireGuard/AnyTLS/SSR）统一由 mihomo 核心测速，
        // 节点可用性由健康快照（核心测速结果）与用户锁定/禁用语义共同决定。
        return true;
      });
    },

    /**
     * 系统抛弃的节点。
     *
     * 两条**相互独立**的规则（任一命中即抛弃，但两者互不修改对方的判定状态）：
     *
     * 规则①「健康状态机确认失效」：`statusMachine === 'disabled'`（连续失败 ≥3 轮，
     *   由 evaluateStateMachine 判定）。单轮 dead 只是 suspect，保留在配置里观察；
     *   恢复连续 alive → active 自动回归。
     *
     * 规则②「核心延迟阈值」（v2.50.0）：节点延迟（mihomo 核心真实 HTTP 延迟，
     *   与列表页展示/红字高亮同一口径 `nodeLatencyMs`）**严格大于**用户配置的
     *   `core_drop_latency_ms`（500–10000，默认 3000）→ 归入「已抛弃」，不输出到配置。
     *
     * **规则② 是筛选依据，不是健康判定**：不把节点写成 dead、不写 health 历史、
     *   不改 statusMachine、不影响延迟统计与排序；节点继续正常测速，
     *   用户把阈值调高后下一轮判定立刻回归。因此两条规则可共存而不互相矛盾。
     *
     * 规则② 的生效前提：仅有可用延迟样本时判定（null / 非有限值不判定）。
     *   核心不可用（status === 'unknown'）时不写快照 → 天然无延迟样本 → 不被本规则抛弃。
     *
     * 边界约定：`latency > threshold` 才抛弃，`latency === threshold` **不**抛弃
     *   （与列表页红字高亮 `latency > state.nodeDropLatency` 完全一致）。
     *
     * 用户主动禁用（getDisabledNodes）与锁定豁免（getNodes 中 locked 优先）语义不变。
     */
    async getDroppedNodes(): Promise<string[]> {
      const health = await getAllNodeHealth(kv);
      const threshold = await readDropLatencyMs(repos);
      return droppedFingerprintsFromHealth(health, threshold);
    },

    /**
     * 清理已退出有效节点池的 health:latest:{fp} 快照（详见接口注释）。
     *
     * 保守策略：任何异常都视为「无法确认有效节点集合」→ 跳过本轮，不删任何键。
     */
    async cleanupOrphanedHealthSnapshots() {
      // ---- 1. 构造有效节点指纹集合（失败即放弃，不猜） ----
      let validFps: Set<string>;
      try {
        // getAll(true)：含停用订阅。停用 ≠ 删除，节点数据仍在库中，随时可能重新启用，
        // 清理其快照会导致重新启用后丢失历史健康信息 —— 因此必须保留。
        const allNodes = await repos.nodes.getAll(true);
        if (!Array.isArray(allNodes)) return { scanned: 0, removed: 0, skipped: true };
        validFps = new Set<string>();
        for (const n of allNodes) {
          // removed_at 墓碑：数据仍在库但已不参与任何配置输出 → 可清理
          if (n.removed_at) continue;
          validFps.add(nodeFingerprint(n));
        }
      } catch {
        // 节点池不可读：宁可不清理，也不能用不完整集合误删有效快照
        return { scanned: 0, removed: 0, skipped: true };
      }

      // ---- 2. 枚举全部 latest 快照 ----
      let keys: Array<{ key: string }>;
      try {
        keys = await kv.list('health:latest:');
      } catch {
        return { scanned: 0, removed: 0, skipped: true };
      }
      if (!Array.isArray(keys)) return { scanned: 0, removed: 0, skipped: true };

      // 两类键都必须能正常枚举，才开始删除，避免部分清理后报告 skipped。
      let historyKeys: Array<{ key: string }>;
      try {
        historyKeys = await kv.list('health:hist:');
      } catch {
        return { scanned: 0, removed: 0, skipped: true };
      }

      // ---- 3. 删除孤儿 latest 快照 ----
      let removed = 0;
      for (const { key } of keys) {
        const fp = key.slice('health:latest:'.length);
        if (!fp) continue;            // 畸形键，保持原样不做判断
        if (validFps.has(fp)) continue; // 有效节点：保留
        try {
          await kv.delete(key);
          removed++;
        } catch {
          // 单个键删除失败不中断整轮，剩余的继续尝试
        }
      }

      // ---- 4. 清理历史保留期之外的数据（兼顾升级前没有 SQLite TTL 的旧记录）；
      //      v2.54.0：已退出有效节点池的指纹（订阅轮换产生的孤儿）历史只保留 24 小时，
      //      不再让它们占满 30 天窗口（实测 463 个当前节点对应 12,576 个历史指纹 / 41k 行）。
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const orphanCutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const { key } of historyKeys) {
        const timestamp = Number(key.slice(key.lastIndexOf(':') + 1));
        if (!Number.isFinite(timestamp)) continue;
        const fp = key.slice('health:hist:'.length, key.lastIndexOf(':'));
        const expired = timestamp < cutoff;
        const orphanOld = !validFps.has(fp) && timestamp < orphanCutoff;
        if (!expired && !orphanOld) continue;
        try {
          await kv.delete(key);
          removed++;
        } catch {
          // 单条删除失败不影响其余清理。
        }
      }

      return { scanned: keys.length + historyKeys.length, removed, skipped: false };
    },

    /**
     * 自动命名后的节点（展示用）。
     * v2.35 起清洗不再写库，节点名只在输出时生成 → 列表页必须走这里，
     * 否则用户看到的是订阅原始名，与生成的配置不一致。
     * 返回重命名后的新数组，不改动入参/库中数据。
     */
    async autoNamed(nodes: Node[]): Promise<Node[]> {
      const copy = nodes.map((n) => ({ ...n }));
      const ipGeoResolver = createIpGeoResolver({
        get: (k) => repos.settings.get(k),
        set: (k, v, ttl) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined),
      }, geoFetch, { offline: true });
      await smartRename(copy, ipGeoResolver, new Set(await this.getLockedNodes()));
      return copy;
    },

    async generate(format: OutputFormat): Promise<string> {
      // v2.38.6：版本号在**读缓存之前**捕获，生成结束后写回沿用同一个版本。
      // 若生成期间有订阅更新把 config_version 自增，这份内容只会写到旧版本键上
      // （无人读取）→ 下一次请求必然 miss 并重新生成，避免“旧内容盖上新版本”。
      const version = await snapshotCache.getVersion();
      // 只缓存 mihomo（90% 拉取量），singbox/v2ray 直接生成
      if (format === 'mihomo') {
        const cached = await snapshotCache.getCachedConfig(format);
        if (cached && cached.version === version) {
          return cached.content;
        }
      }

      // 获取已过滤的节点（去重 + 禁用/死节点过滤）
      const nodes = await this.getNodes();

      // 自动命名（v2.34 废弃人工清洗）：[旗帜][国家代码] [协议] [延迟ms]-NN
      const ipGeoResolver = createIpGeoResolver({
        get: (k) => repos.settings.get(k),
        set: (k, v, ttl) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined),
      }, geoFetch, { offline: true });
      const healthList = await getAllNodeHealth(kv);
      const healthByFp = new Map<string, NodeHealthLatest>(healthList.map(h => [h.fingerprint, h]));
      const lockedSet = new Set(await this.getLockedNodes());
      await smartRename(nodes, ipGeoResolver, lockedSet);

      // 输出国家组过滤（必须在 smartRename 之后：此时 metadata.country 才被写入）。
      // 空集合 = 不过滤；锁定节点强制保留；未识别国家默认排除。
      const allowCountries = new Set(await this.getOutputCountries());
      const countryNodes = allowCountries.size === 0
        ? nodes
        : nodes.filter((n) => isCountryAllowed(n, allowCountries, lockedSet));

      // v2.54.9: 吞吐筛选（4MB -> 10MB）不合格节点不进入配置；锁定节点豁免；
      // v2.55.2: 只要存在 7 天内吞吐结果（筛选已启用），输出只保留「可用节点」：
      //   锁定节点 + 通过地区/延迟筛选且吞吐已通过的节点；未测/过期节点不再临时混入。
      //   没有任何有效吞吐结果（未跑过筛选/结果过期）时沿用旧规则，避免清空配置。
      const throughputState = await getFreshThroughputState(kv);
      const outputNodes = countryNodes.filter((n) => {
        const fp = nodeFingerprint(n);
        if (lockedSet.has(fp)) return true;
        if (!throughputState.active) return true;
        return throughputState.passed.has(fp);
      });
      logInfo('output', '生成输出配置', {
        format,
        countryNodes: countryNodes.length,
        outputNodes: outputNodes.length,
        locked: lockedSet.size,
        throughputActive: throughputState.active,
        throughputPassed: throughputState.passed.size,
        throughputFailed: throughputState.failed.size,
      });

      let content = '';
      switch (format) {
        case 'mihomo':
          content = await generateMihomoConfig(
            outputNodes,
            await this.getSelectedRules(),
            await this.getMergedGroups(),
            ipGeoResolver,
            new Set(await this.getDisabledGroupKeys()),
            buildScoreOf(outputNodes, healthByFp)
          );
          // 写缓存（沿用生成开始时的版本）
          await snapshotCache.setCachedConfig(format, content, version);
          await repos.settings.set('config_last_generated_at', String(Date.now()));
          break;
        case 'singbox':
          content = generateSingboxConfig(outputNodes);
          break;
        case 'v2ray':
        case 'v2rayn':
        case 'nekoray':
        case 'shadowrocket':
          content = generateBase64Config(outputNodes);
          break;
        default:
          content = '';
      }
      return content;
    },

    async generateOutput(format: OutputFormat): Promise<OutputResult> {
      const content = await this.generate(format);
      return {
        content,
        contentType: FORMAT_META[format].contentType,
        filename: FORMAT_META[format].filename,
      };
    },

    async resetCache(): Promise<void> {
      await snapshotCache.invalidateAll();
    },

    async outputStatus(): Promise<OutputStatus> {
      const dataVersion = await snapshotCache.getVersion();
      const snapshot = await snapshotCache.peek('mihomo');
      const lastRaw = await repos.settings.get('config_last_generated_at');
      const lastNum = lastRaw ? Number(lastRaw) : NaN;
      const lastGeneratedAt = Number.isFinite(lastNum) && lastNum > 0 ? lastNum : null;

      // 口径严格对齐 getAll(true)/getAll()/getNodes()，不重复计数
      const dedupAll = deduplicateNodes(await repos.nodes.getAll(true));
      const dedupEnabled = deduplicateNodes(await repos.nodes.getAll());
      const disabled = new Set(await this.getDisabledNodes());
      const dropped = new Set(await this.getDroppedNodes());
      const locked = new Set(await this.getLockedNodes());
      const allowCountries = new Set(await this.getOutputCountries());
      const throughputState = await getFreshThroughputState(kv);

      // 国家过滤生效时，必须先解析国家码（与 generate() 同源：smartRename 写 metadata.country）。
      // 只在过滤开启时解析，避免无谓的外部查询；生成过一次后 ip_geo 缓存已热。
      let statusNodes = dedupEnabled;
      if (allowCountries.size > 0) {
        statusNodes = dedupEnabled.map((n) => ({ ...n }));
        const ipGeoResolver = createIpGeoResolver({
          get: (k) => repos.settings.get(k),
          set: (k, v, ttl) => repos.settings.set(k, v, ttl ? { expirationTtl: ttl } : undefined),
        }, geoFetch, { offline: true });
        await smartRename(statusNodes, ipGeoResolver, locked);
      }

      const excluded = {
        // 停用订阅的节点：getAll() 已排除，差值即数量（去重口径与上面一致）
        subscriptionDisabled: Math.max(0, dedupAll.length - dedupEnabled.length),
        removed: 0,
        disabled: 0,
        dropped: 0,
        country: 0,
        throughput: 0,
      };
      let inOutput = 0;
      // v2.47.0：输出页统计卡需要「锁定节点」「覆盖地区」，与 inOutput 同口径一次算出
      let lockedInOutput = 0;
      const regions = new Set<string>();
      for (const n of statusNodes) {
        const fp = nodeFingerprint(n);
        // 与 getNodes() 完全一致的优先级：锁定豁免 → removed → 禁用 → 抛弃 → 国家未启用
        if (locked.has(fp)) {
          inOutput++;
          lockedInOutput++;
        } else if (n.removed_at) {
          excluded.removed++;
          continue;
        } else if (disabled.has(fp)) {
          excluded.disabled++;
          continue;
        } else if (dropped.has(fp)) {
          excluded.dropped++;
          continue;
        } else if (!isCountryAllowed(n, allowCountries, locked)) {
          excluded.country++;
          continue;
        } else if (throughputState.active && !throughputState.passed.has(fp)) {
          excluded.throughput++;
          continue;
        } else {
          inOutput++;
        }
        // v2.50.8：masque 不做国家码，不参与地区统计
        if (n.protocol === 'masque') continue;
        const country = n.metadata?.country;
        if (country) regions.add(country);
      }

      return {
        dataVersion,
        snapshot,
        stale: !snapshot || snapshot.version !== dataVersion,
        lastGeneratedAt,
        nodes: { ingested: dedupAll.length, inOutput, locked: lockedInOutput, regions: regions.size, excluded },
      };
    },
  };
}

/**
 * 生成单节点链接（无 Base64 编码，调试用）
 */
export function nodeToLink(node: Node): string {
  return nodeToUrl(node);
}
