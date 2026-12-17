/**
 * 订阅级节点健康汇总（v2.54.1）
 *
 * 仪表盘「需要关注」按订阅展示：该订阅一共拉进多少节点、其中探测不通多少。
 * 目的：如果某个订阅号称 50 个节点、实际全部不通，用户可以直接看出它不值得保留。
 *
 * 口径：
 *  - 只统计该订阅下未移除（!removed_at）的节点，按指纹（server:port:protocol[:xhttp]）去重；
 *  - alive = health:latest.status === 'alive'；
 *  - dead（不通）= 有最新快照且 status !== 'alive'；
 *  - unprobed（未探测）= 没有最新快照（刚加入/尚未测速）；
 *  - total = alive + dead + unprobed。
 */
import { nodeFingerprint, type Node } from '@/models/node';
import type { NodeHealthLatest } from '@/services/node-probe.service';

export interface SubscriptionHealthSummary {
  /** 去重后的有效节点数（不含 removed_at） */
  total: number;
  /** 探测存活 */
  alive: number;
  /** 探测不通 */
  dead: number;
  /** 尚未探测 */
  unprobed: number;
}

export function summarizeSubscriptionHealth(
  nodes: Node[],
  healthByFp: Map<string, Pick<NodeHealthLatest, 'status'>>
): SubscriptionHealthSummary {
  const seen = new Set<string>();
  let total = 0;
  let alive = 0;
  let dead = 0;
  let unprobed = 0;
  for (const n of nodes) {
    if (n.removed_at) continue;
    const fp = nodeFingerprint(n);
    if (seen.has(fp)) continue;
    seen.add(fp);
    total++;
    const h = healthByFp.get(fp);
    if (!h) {
      unprobed++;
    } else if (h.status === 'alive') {
      alive++;
    } else {
      dead++;
    }
  }
  return { total, alive, dead, unprobed };
}

/** 仪表盘返回的单订阅健康条目 */
export interface SubscriptionHealthEntry extends SubscriptionHealthSummary {
  id: string;
  name: string;
  enabled: boolean;
  status: string;
}
