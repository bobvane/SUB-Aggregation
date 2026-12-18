/**
 * 订阅服务 - Subscription Service
 * TASK 3.x：订阅的创建、删除、更新、查询
 * 更新流程：Fetch → Decode → Parse → Normalize → Store（EPIC 3/4 接入）
 * 支持：订阅 URL 和直接节点链接（vless:// 等）
 * v2.32: 增加 Subscription Diff + 节点探测触发
 */

import { Subscription } from '@/models/subscription';
import { Node } from '@/models/node';
import { Repositories } from '@/storage/kv';
import { KVStorage } from '@/storage/kv';
import { logInfo, logError } from './app-logger.service';
import {
  parseSubscriptionContent,
  applyRules,
} from '@/parser';
import { nodeFingerprint } from '@/services/node-probe.service';
import { createOperationLog } from '@/services/operation-log.service';
import { createSnapshotCache } from '@/services/config-cache.service';

const NODE_LINK_PREFIXES = ['vmess://', 'vless://', 'trojan://', 'ss://', 'ssr://', 'hysteria2://', 'tuic://'];
/**
 * 失败订阅的自动重试退避：1h / 2h / 4h。
 *
 * 调度器只在整点检查重试（`0 * * * *`），分钟级退避会被下一个整点吞掉；
 * v2.53.2 起把退避改成小时，与 CHANGELOG 中“1、2、4 小时”的既有描述一致。
 */
const SUBSCRIPTION_RETRY_DELAYS_MS = [1, 2, 4].map((hours) => hours * 60 * 60 * 1000);

/**
 * 判断是否为直接节点链接（非 HTTP 订阅 URL）
 */
export function isNodeLink(url: string): boolean {
  return NODE_LINK_PREFIXES.some(prefix => url.trim().toLowerCase().startsWith(prefix));
}

export interface DiffResult {
  added: number;
  removed: number;
  unchanged: number;
  changed: number;
  addedNodes: Node[];
  removedNodes: Node[];
  changedNodes: Node[];
}

export interface SubscriptionService {
  list(): Promise<Subscription[]>;
  getById(id: string): Promise<Subscription | null>;
  create(name: string, url: string): Promise<Subscription>;
  delete(id: string): Promise<boolean>;
  updateDetails(id: string, input: { name?: string; url?: string }): Promise<Subscription | null>;
  setEnabled(id: string, enabled: boolean): Promise<Subscription | null>;
  update(id: string, fetcher: (url: string) => Promise<string>, nowMs?: number): Promise<{
    subscription: Subscription;
    nodes: Node[];
    nodeCount: number;
    diff: DiffResult;
  }>;
  /** v2.32: 触发全量节点探测（异步，不阻塞） */
  triggerProbe(): Promise<void>;
}

function diffNodes(oldNodes: Node[], newNodes: Node[]): DiffResult {
  const oldMap = new Map(oldNodes.map(n => [nodeFingerprint(n), n]));
  const newMap = new Map(newNodes.map(n => [nodeFingerprint(n), n]));
  
  const addedNodes: Node[] = [];
  const removedNodes: Node[] = [];
  const changedNodes: Node[] = [];
  let unchanged = 0;
  
  // 新增 + 变化
  for (const [fp, newNode] of newMap) {
    const oldNode = oldMap.get(fp);
    if (!oldNode) {
      // 新增节点
      addedNodes.push({ ...newNode, original_address: newNode.server, first_seen_at: Date.now() });
    } else {
      // 对比字段是否变化（排除 dynamic 字段）
      const fields = ['name', 'server', 'port', 'protocol', 'password', 'uuid', 'tls', 'transport', 'flow', 'pbk', 'sid', 'sni', 'allowInsecure'];
      const isChanged = fields.some(f => oldNode[f as keyof Node] !== newNode[f as keyof Node]);
      
      if (isChanged || oldNode.removed_at) {
        // 变化节点（或此前已被移除、现在重新出现的节点）：保留 original_address、first_seen_at；
        // v2.54.0：重新出现 = 复活，清掉墓碑标记，避免永远被 removed_at 过滤掉。
        changedNodes.push({
          ...newNode,
          original_address: oldNode.original_address ?? oldNode.server,
          first_seen_at: oldNode.first_seen_at ?? Date.now(),
          removed_at: null,
          status: 'active',
        });
      } else {
        unchanged++;
      }
    }
  }
  
  // 删除（tombstone：标记 removed_at，不物理删除）
  for (const [fp, oldNode] of oldMap) {
    if (!newMap.has(fp)) {
      removedNodes.push({ ...oldNode, removed_at: oldNode.removed_at ?? Date.now(), status: 'removed' as const });
    }
  }
  
  return {
    added: addedNodes.length,
    removed: removedNodes.length,
    unchanged,
    changed: changedNodes.length,
    addedNodes,
    removedNodes,
    changedNodes,
  };
}

/** 墓碑保留时长：超过后从存储数组中剪除，避免轮换订阅让节点数组无限增长 */
const TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function mergeNodes(oldNodes: Node[], diff: DiffResult): Node[] {
  const result: Node[] = [];
  const removedFps = new Set(diff.removedNodes.map(nodeFingerprint));
  const now = Date.now();
  
  // 保留未删除的旧节点（保留 original_address/first_seen_at/status）
  for (const oldNode of oldNodes) {
    if (!removedFps.has(nodeFingerprint(oldNode))) {
      result.push(oldNode);
    }
  }

  // v2.54.0：消失的节点写入墓碑（removed_at）而不是物理删除。
  // 旧实现从未把 diff.removedNodes 合并回结果，注释里的 tombstone 分支从未生效：
  // 订阅源临时返回残缺（解析异常/源站抖动）会直接丢掉节点及其健康/锁定关联。
  const oldByFp = new Map(oldNodes.map((n) => [nodeFingerprint(n), n]));
  for (const removed of diff.removedNodes) {
    const fp = nodeFingerprint(removed);
    const base = oldByFp.get(fp) ?? removed;
    const tombAt = base.removed_at ?? removed.removed_at ?? now;
    if (base.removed_at && now - base.removed_at > TOMBSTONE_RETENTION_MS) continue;
    result.push({ ...base, removed_at: tombAt, status: 'removed' as const });
  }
  
  // 添加新增节点
  result.push(...diff.addedNodes);
  
  // 更新变化节点
  for (const changed of diff.changedNodes) {
    const idx = result.findIndex(n => nodeFingerprint(n) === nodeFingerprint(changed));
    if (idx >= 0) result[idx] = changed;
    else result.push(changed);
  }
  
  return result;
}

export function createSubscriptionService(
  repos: Repositories,
  getRules: () => Promise<{ type: 'include' | 'exclude' | 'replace'; pattern: string; enabled?: boolean }[]>,
  kv: KVStorage
): SubscriptionService {
  const opLog = createOperationLog(kv);
  // v2.38.6：订阅数据变化必须让 mihomo 快照失效（手动/自动更新共用本服务，避免漏掉自动路径）
  const snapshotCache = createSnapshotCache(kv);

  return {
    async list() {
      return repos.subscriptions.list();
    },

    async getById(id: string) {
      return repos.subscriptions.getById(id);
    },

    async create(name: string, url: string) {
      return repos.subscriptions.create({ name, url });
    },

    async delete(id: string) {
      return repos.subscriptions.delete(id);
    },

    async updateDetails(id: string, input: { name?: string; url?: string }) {
      const existing = await repos.subscriptions.getById(id);
      if (!existing) return null;

      const patch: Partial<Subscription> = {};
      if (input.name !== undefined) patch.name = input.name;

      // 订阅地址变化后，旧的失败/重试状态不再对应当前地址，重置为可更新状态。
      // 节点保留到下一次「更新」，避免编辑名称时误删已有缓存。
      if (input.url !== undefined && input.url !== existing.url) {
        patch.url = input.url;
        patch.status = 'active';
        patch.errorMessage = undefined;
        patch.retryCount = 0;
        patch.nextRetryAt = undefined;
        patch.lastErrorAt = undefined;
      }

      if (Object.keys(patch).length === 0) return existing;

      const updated = await repos.subscriptions.update(id, patch);
      // 名称/地址属于订阅元数据；失效配置快照，避免下游继续使用旧的订阅标识。
      await snapshotCache.invalidateAll();
      await opLog.logManualAction(`编辑订阅「${updated?.name ?? existing.name}」`);
      return updated;
    },

    async setEnabled(id: string, enabled: boolean) {
      const existing = await repos.subscriptions.getById(id);
      if (!existing) return null;
      const updated = await repos.subscriptions.update(id, { enabled });
      // v2.38.6：启用/停用会改变进配置的节点集合 → 快照失效
      await snapshotCache.invalidateAll();
      return updated;
    },

    async update(id: string, fetcher: (url: string) => Promise<string>, nowMs?: number) {
      const existing = await repos.subscriptions.getById(id);
      if (!existing) {
        throw new Error('Subscription not found');
      }
      // 自动更新由整点 cron 触发：用 tick 时刻而不是实际完成时刻，
      // 让 1h/2h/4h 的失败退避正好落在后续整点上（避免每次都滑到再下一个整点）。
      const attemptAt = nowMs ?? Date.now();
      logInfo('subscription', '开始拉取订阅', { id, name: existing.name });

      try {
        // 1. 获取内容：如果是节点链接（vless:// 等），直接当作内容解析
        //    否则通过 HTTP 抓取订阅
        const raw = isNodeLink(existing.url)
          ? existing.url  // 直接节点链接，本身即内容
          : await fetcher(existing.url);

        // 2. 解析 + 标准化
        const parsed = parseSubscriptionContent(raw, id);
        // 3. 不去重：记录原始节点（去重在节点列表页面统一做）
        let newNodes = parsed.nodes;
        // 4. 应用规则（关键字过滤）
        const rules = await getRules();
        newNodes = applyRules(newNodes, rules);

        // 5. 获取旧节点用于 Diff
        const oldNodes = await repos.nodes.getBySubscription(id);

        // 6. 计算 Diff
        const diff = diffNodes(oldNodes, newNodes);

        // 7. 合并节点（保留 tombstone、original_address、first_seen_at）
        // v2.35：原「清洗规则」段已废弃，节点名改为生成时自动命名（smartRename）
        const mergedNodes = mergeNodes(oldNodes, diff);

        // 9. 写入节点缓存
        await repos.nodes.setBySubscription(id, mergedNodes);

        const updated = await repos.subscriptions.update(id, {
          status: 'active',
          lastFetchAt: attemptAt,
          nodeCount: mergedNodes.filter(n => !n.removed_at).length,
          errorMessage: undefined,
          retryCount: 0,
          nextRetryAt: undefined,
          lastErrorAt: undefined,
        });

        // 10. v2.38.6：节点数据已落库 → 配置快照失效（不重拉订阅、不测速、不查国家码）
        //     失败只告警不回滚：数据已写入，下一次显式动作仍可修正快照。
        try {
          await snapshotCache.invalidateAll();
        } catch (e) {
          console.warn('[SubscriptionUpdate] 配置快照失效失败(不影响本次更新):', (e as Error).message);
        }

        // 11. 记录操作日志
        await opLog.logSubscriptionUpdate(existing.name, diff.added, diff.removed, diff.unchanged, diff.changed);
        logInfo('subscription', '订阅更新成功', {
          id, name: existing.name, nodeCount: mergedNodes.filter(n => !n.removed_at).length,
          added: diff.added, removed: diff.removed, changed: diff.changed, unchanged: diff.unchanged,
        });

        return {
          subscription: updated!,
          nodes: mergedNodes,
          nodeCount: mergedNodes.filter(n => !n.removed_at).length,
          diff,
        };
      } catch (err) {
        const failedAt = attemptAt;
        const retryCount = Math.min((existing.retryCount ?? 0) + 1, SUBSCRIPTION_RETRY_DELAYS_MS.length + 1);
        const retryDelay = SUBSCRIPTION_RETRY_DELAYS_MS[retryCount - 1];
        await repos.subscriptions.update(id, {
          status: 'error',
          errorMessage: (err as Error).message,
          retryCount,
          nextRetryAt: retryDelay ? failedAt + retryDelay : undefined,
          lastErrorAt: failedAt,
        });
        logError('subscription', '订阅更新失败', { id, name: existing.name, retryCount, error: (err as Error).message });
        throw err;
      }
    },

    async triggerProbe() {
      // 异步触发，不阻塞响应
      // 实际探测逻辑在 app.ts scheduled handler 里调用
    },
  };
}
