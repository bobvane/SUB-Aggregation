/**
 * WARP 实验页服务（独立模块）
 *
 * 目标：只做「注册 Cloudflare WARP MASQUE 设备 + 生成 MASQUE H2/H3 节点预览」。
 *
 * 隔离约定（重要）：
 *   - 只读写自己的 KV 键 warp_lab:*；
 *   - 不 import config.service / node-probe / models/node；
 *   - 不写入 nodes:*、health:*、settings:*，不参与输出配置、测速、节点列表；
 *   - 删除本文件与相关路由/页面即可完全移除该功能。
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { parse, stringify } from 'yaml';
import type { FetchFn } from '@/engine/http-client';
import { MIHOMO_BASE_LAYER } from '@/generator/mihomo-base';

export const WARP_LAB_ACCOUNT_KEY = 'warp_lab:account';
export const WARP_LAB_NODES_KEY = 'warp_lab:nodes';

/**
 * MASQUE 握手默认 SNI。
 *
 * v2.51.5 起改为 speed.cloudflare.com：
 *   - 旧官方值 consumer-masque.cloudflareclient.com 特征过于明显，已被针对性阻断；
 *   - usque-app 默认、masque.pages.dev 推荐都用 speed.cloudflare.com；
 *   - SNI 只影响握手伪装，不决定 WARP 出口国家。
 */
export const WARP_LAB_DEFAULT_SNI = 'speed.cloudflare.com';

/** 旧版本默认值：仅用于前端迁移，不再作为可选项。 */
export const WARP_LAB_LEGACY_SNIS = ['consumer-masque.cloudflareclient.com'];

export interface WarpLabSniOption {
  value: string;
  label: string;
  recommended?: boolean;
}

/** 页面下拉可选 SNI：都是可直连、能通过 Cloudflare 边缘握手的域名。 */
export const WARP_LAB_SNI_OPTIONS: WarpLabSniOption[] = [
  { value: 'speed.cloudflare.com', label: 'speed.cloudflare.com（推荐）', recommended: true },
  { value: 'www.cloudflare.com', label: 'www.cloudflare.com' },
  { value: 'cdn.jsdelivr.net', label: 'cdn.jsdelivr.net' },
  { value: 'www.speedtest.net', label: 'www.speedtest.net' },
  { value: 'cloudflare.dev', label: 'cloudflare.dev' },
  { value: 'research.cloudflare.com', label: 'research.cloudflare.com' },
  { value: 'www.microsoft.com', label: 'www.microsoft.com' },
  { value: 'www.apple.com', label: 'www.apple.com' },
  { value: 'www.bing.com', label: 'www.bing.com' },
];

/** 默认端点：MASQUE QUIC 的 .1/.2 与 H2 池里的常见地址 */
export const WARP_LAB_DEFAULT_ENDPOINTS = [
  '162.159.198.1:443',
  '162.159.198.2:443',
  '162.159.199.1:443',
  '162.159.199.2:443',
];

const MASQUE_REG_URL = 'https://api.cloudflareclient.com/v0a4471/reg';
const MASQUE_CLIENT_VERSION = 'a-6.35-4471';
const MASQUE_USER_AGENT = 'WARP for Android';
const MASQUE_MAX_ENDPOINTS = 20;

export interface WarpLabAccount {
  id: string;
  token: string;
  /** base64(DER SEC1 EC private key) */
  privateKey: string;
  /** base64(DER SPKI peer public key)，mihomo 的 public-key 用这个 */
  peerPublicKey: string;
  /** API 原始 PEM（仅保留用于诊断，不返回前端） */
  peerPublicKeyPem?: string;
  ipv4: string;
  ipv6: string;
  registeredAt: number;
}

export interface WarpLabNode {
  id: string;
  name: string;
  transport: 'h2' | 'h3';
  server: string;
  port: number;
  sni: string;
  /** 完整 mihomo proxy YAML（含私钥；仅用于复制，不在前端表格里直接展示） */
  yaml: string;
  createdAt: number;
}

export interface WarpLabStorage {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface GenerateWarpLabOptions {
  endpoints?: string[];
  sni?: string;
  h2?: boolean;
  h3?: boolean;
}

/** 去掉 PEM 头尾与换行，得到 base64(DER) */
export function normalizePeerKey(raw: string): string {
  const s = String(raw ?? '').trim();
  const m = /-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/.exec(s);
  if (m) return m[1].replace(/\s+/g, '');
  return s.replace(/\s+/g, '');
}

/** 解析 host:port（支持 [v6]:port 与裸 host，默认 443） */
export function parseWarpEndpoint(raw: string): { host: string; port: number } {
  const s = String(raw ?? '').trim();
  if (!s) throw new Error('端点不能为空');
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s);
  if (m) {
    return { host: m[1], port: validatePort(Number(m[2])) };
  }
  const idx = s.lastIndexOf(':');
  if (idx > 0 && /^\d+$/.test(s.slice(idx + 1))) {
    return { host: s.slice(0, idx), port: validatePort(Number(s.slice(idx + 1))) };
  }
  return { host: s, port: 443 };
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535');
  return port;
}

function normalizeEndpoints(list: string[] | undefined): { host: string; port: number }[] {
  const raw = Array.isArray(list) && list.length > 0 ? list : WARP_LAB_DEFAULT_ENDPOINTS;
  const out: { host: string; port: number }[] = [];
  const seen = new Set<string>();
  for (const line of raw) {
    for (const part of String(line).split(/[\n,]/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const ep = parseWarpEndpoint(trimmed);
      const key = `${ep.host}:${ep.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ep);
      if (out.length > MASQUE_MAX_ENDPOINTS) {
        throw new Error(`端点最多 ${MASQUE_MAX_ENDPOINTS} 个`);
      }
    }
  }
  if (out.length === 0) throw new Error('至少需要一个端点');
  return out;
}

function yamlQuote(value: string): string {
  return JSON.stringify(String(value));
}

/** 生成 mihomo 可直接使用的 masque 出站 YAML */
export function buildMasqueYaml(
  account: WarpLabAccount,
  node: { name: string; transport: 'h2' | 'h3'; server: string; port: number; sni: string }
): string {
  const lines: string[] = [
    `- name: ${yamlQuote(node.name)}`,
    '  type: masque',
    `  server: ${yamlQuote(node.server)}`,
    `  port: ${node.port}`,
    `  sni: ${yamlQuote(node.sni)}`,
    `  private-key: ${yamlQuote(account.privateKey)}`,
    `  public-key: ${yamlQuote(account.peerPublicKey)}`,
  ];
  if (account.ipv4) lines.push(`  ip: ${yamlQuote(account.ipv4)}`);
  if (account.ipv6) lines.push(`  ipv6: ${yamlQuote(account.ipv6)}`);
  if (node.transport === 'h2') lines.push('  network: h2');
  lines.push(
    '  congestion-controller: bbr',
    '  ip-stack:',
    '    mode: gvisor',
    '  handshake-timeout: 15',
    '  udp: true'
  );
  return lines.join('\n');
}

/** 根据账号与端点生成 H2/H3 节点（不写库，纯函数） */
export function generateMasqueNodes(
  account: WarpLabAccount,
  opts: GenerateWarpLabOptions = {}
): WarpLabNode[] {
  const endpoints = normalizeEndpoints(opts.endpoints);
  const sni = String(opts.sni ?? '').trim() || WARP_LAB_DEFAULT_SNI;
  const wantH2 = opts.h2 !== false;
  const wantH3 = opts.h3 !== false;
  if (!wantH2 && !wantH3) throw new Error('至少选择 H2 或 H3 一种传输');
  const transports: Array<'h2' | 'h3'> = [];
  if (wantH2) transports.push('h2');
  if (wantH3) transports.push('h3');

  const nodes: WarpLabNode[] = [];
  const createdAt = Date.now();
  for (const transport of transports) {
    endpoints.forEach((ep, index) => {
      const name = `WARP-${transport.toUpperCase()}-${String(index + 1).padStart(2, '0')}`;
      nodes.push({
        id: `${transport}-${ep.host}-${ep.port}`,
        name,
        transport,
        server: ep.host,
        port: ep.port,
        sni,
        yaml: buildMasqueYaml(account, { name, transport, server: ep.host, port: ep.port, sni }),
        createdAt,
      });
    });
  }
  return nodes;
}

export interface WarpLabNodeItem {
  server: string;
  port: number;
  transport: 'h2' | 'h3';
}

/**
 * 按「已通过存活验证的端点」逐条生成节点（v2.50.4）。
 * 与 generateMasqueNodes 的区别：每个端点只生成它实际验证通过的传输方式，
 * 不会给一个只测了 H3 的端点再补一个 H2 节点。
 */
export function generateMasqueNodesFromItems(
  account: WarpLabAccount,
  items: WarpLabNodeItem[],
  sni?: string
): WarpLabNode[] {
  const resolvedSni = String(sni ?? '').trim() || WARP_LAB_DEFAULT_SNI;
  const counters = { h2: 0, h3: 0 };
  const seen = new Set<string>();
  const nodes: WarpLabNode[] = [];
  const createdAt = Date.now();
  for (const item of items) {
    const transport: 'h2' | 'h3' = item.transport === 'h2' ? 'h2' : 'h3';
    const server = String(item.server ?? '').trim();
    if (!server) throw new Error('端点地址不能为空');
    const port = validatePort(Number(item.port));
    const id = `${transport}-${server}-${port}`;
    if (seen.has(id)) continue;
    seen.add(id);
    counters[transport]++;
    const name = `WARP-${transport.toUpperCase()}-${String(counters[transport]).padStart(2, '0')}`;
    nodes.push({
      id,
      name,
      transport,
      server,
      port,
      sni: resolvedSni,
      yaml: buildMasqueYaml(account, { name, transport, server, port, sni: resolvedSni }),
      createdAt,
    });
  }
  if (nodes.length === 0) throw new Error('至少需要一个有效端点');
  return nodes;
}

/**
 * 生成包含所有已生成 WARP 节点的完整 mihomo 配置（v2.51.3）。
 * 每条 node.yaml 是 `- name: ...` 的代理条目，解析后合并成一份标准配置。
 */
export function buildWarpLabMihomoConfig(nodes: WarpLabNode[]): string {
  const proxies: Record<string, unknown>[] = [];
  for (const node of nodes) {
    try {
      const parsed = parse(node.yaml);
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed[0] &&
        typeof parsed[0] === 'object'
      ) {
        const proxy = parsed[0] as Record<string, unknown>;
        // 旧数据可能还是 5 秒；导出时统一抬到 15 秒，避免用户必须重新生成节点。
        if (proxy.type === 'masque') proxy['handshake-timeout'] = 15;
        proxies.push(proxy);
      }
    } catch {
      // 跳过无法解析的条目
    }
  }
  if (proxies.length === 0) throw new Error('没有可用的 WARP 节点');
  const names = proxies.map((p) => String(p.name));
  const groupNodes = names.length > 0 ? names : ['DIRECT'];
  return stringify(
    {
      'mixed-port': 7890,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'info',
      // v2.51.8：直接复用主输出配置的 BASE_LAYER（DNS/TUN/sniffer/geox/ntp）。
      // 这层是项目输出页长期使用、已验证可运行的框架。
      ...MIHOMO_BASE_LAYER,
      proxies,
      'proxy-groups': [
        {
          name: '节点选择',
          type: 'select',
          'default-selected': '自动选择',
          proxies: ['自动选择', '手动切换', 'DIRECT'],
        },
        {
          name: '手动切换',
          type: 'select',
          'default-selected': groupNodes[0],
          proxies: groupNodes,
        },
        {
          name: '自动选择',
          type: 'url-test',
          url: 'https://www.gstatic.com/generate_204',
          interval: 300,
          timeout: 15000,
          tolerance: 50,
          'expected-status': 204,
          'max-failed-times': 3,
          proxies: groupNodes,
        },
        {
          name: '国外媒体',
          type: 'select',
          'default-selected': '自动选择',
          proxies: ['节点选择', '手动切换', '自动选择', 'DIRECT'],
        },
        {
          name: 'YouTube',
          type: 'select',
          'default-selected': '自动选择',
          proxies: ['节点选择', '手动切换', '自动选择', 'DIRECT'],
        },
        {
          name: 'Google服务',
          type: 'select',
          'default-selected': '自动选择',
          proxies: ['节点选择', '手动切换', '自动选择', 'DIRECT'],
        },
        {
          name: '漏网之鱼',
          type: 'select',
          'default-selected': '自动选择',
          proxies: ['节点选择', '手动切换', '自动选择', 'DIRECT'],
        },
        {
          name: 'GLOBAL',
          type: 'select',
          'default-selected': '自动选择',
          proxies: [
            '节点选择',
            '手动切换',
            '自动选择',
            '国外媒体',
            'YouTube',
            'Google服务',
            '漏网之鱼',
            'DIRECT',
          ],
        },
      ],
      rules: [
        'GEOSITE,youtube,YouTube',
        'GEOSITE,google,Google服务',
        'GEOSITE,netflix,国外媒体',
        'GEOSITE,disney,国外媒体',
        'GEOSITE,hbo,国外媒体',
        'GEOSITE,primevideo,国外媒体',
        'MATCH,漏网之鱼',
      ],
    },
    { indent: 2, lineWidth: 0, aliasDuplicateObjects: false }
  );
}

export function maskWarpLabAccount(account: WarpLabAccount): Record<string, unknown> {
  return {
    id: account.id ? `****${account.id.slice(-4)}` : '',
    ipv4: account.ipv4,
    ipv6: account.ipv6,
    registeredAt: account.registeredAt,
  };
}

interface CloudflareRegResponse {
  id?: string;
  token?: string;
  config?: {
    peers?: Array<{ public_key?: string }>;
    interface?: { addresses?: { v4?: string; v6?: string } };
  };
}

async function cfRequest(
  fetchFn: FetchFn,
  method: 'POST' | 'PATCH',
  url: string,
  token: string,
  body: Record<string, unknown>
): Promise<CloudflareRegResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': MASQUE_USER_AGENT,
    'CF-Client-Version': MASQUE_CLIENT_VERSION,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchFn(url, { method, headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Cloudflare API HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text) as CloudflareRegResponse;
  } catch {
    throw new Error('Cloudflare API 返回了非 JSON 内容');
  }
}

/**
 * 注册一个 WARP MASQUE 设备（两步：先建 wireguard 占位设备，再换 ECDSA 公钥并切 masque）。
 * 这是匿名设备注册，不是邮箱/密码登录。
 */
export async function registerMasqueDevice(fetchFn: FetchFn): Promise<WarpLabAccount> {
  const first = await cfRequest(fetchFn, 'POST', MASQUE_REG_URL, '', {
    key: randomBytes(32).toString('base64'),
    install_id: '',
    fcm_token: '',
    tos: new Date().toISOString(),
    model: 'PC',
    serial_number: randomBytes(8).toString('base64'),
    os_version: '10',
    key_type: 'curve25519',
    tunnel_type: 'wireguard',
    locale: 'en_US',
  });
  const id = String(first.id ?? '');
  const token = String(first.token ?? '');
  if (!id || !token) throw new Error('WARP 注册响应缺少 id/token');

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privDer = privateKey.export({ type: 'sec1', format: 'der' }) as Buffer;
  const pubDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const enrolled = await cfRequest(fetchFn, 'PATCH', `${MASQUE_REG_URL}/${id}`, token, {
    key: pubDer.toString('base64'),
    key_type: 'secp256r1',
    tunnel_type: 'masque',
    name: 'SUB-Aggregation WARP Lab',
  });
  const peerPem = String(enrolled?.config?.peers?.[0]?.public_key ?? '');
  if (!peerPem) throw new Error('WARP 注册响应缺少 peer public key');
  const ipv4 = String(enrolled?.config?.interface?.addresses?.v4 ?? '');
  const ipv6 = String(enrolled?.config?.interface?.addresses?.v6 ?? '');

  return {
    id,
    token,
    privateKey: privDer.toString('base64'),
    peerPublicKey: normalizePeerKey(peerPem),
    peerPublicKeyPem: peerPem,
    ipv4,
    ipv6,
    registeredAt: Date.now(),
  };
}

export async function readWarpLabAccount(storage: WarpLabStorage): Promise<WarpLabAccount | null> {
  try {
    const raw = await storage.get(WARP_LAB_ACCOUNT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WarpLabAccount;
    return parsed && parsed.privateKey && parsed.peerPublicKey ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveWarpLabAccount(storage: WarpLabStorage, account: WarpLabAccount): Promise<void> {
  await storage.put(WARP_LAB_ACCOUNT_KEY, JSON.stringify(account));
}

export async function readWarpLabNodes(storage: WarpLabStorage): Promise<WarpLabNode[]> {
  try {
    const raw = await storage.get(WARP_LAB_NODES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WarpLabNode[]) : [];
  } catch {
    return [];
  }
}

export async function saveWarpLabNodes(storage: WarpLabStorage, nodes: WarpLabNode[]): Promise<void> {
  await storage.put(WARP_LAB_NODES_KEY, JSON.stringify(nodes));
}

export async function clearWarpLab(storage: WarpLabStorage): Promise<void> {
  await storage.delete(WARP_LAB_ACCOUNT_KEY);
  await storage.delete(WARP_LAB_NODES_KEY);
}
