/**
 * ECH 节点（edgetunnel VLESS + WS + TLS）：
 * - 链接 `ech=query-server-name+DoH` 与 Clash 订阅 `ech-opts` 都能解析并还原为 mihomo ech-opts；
 * - 生成配置自动把 ECH 查询域名（cloudflare-ech.com / 节点 host / sni）写进 dns.nameserver-policy，
 *   对齐 edgetunnel 订阅自带的 ECH DNS 设置。
 */
import { describe, it, expect } from 'vitest';
import { parse as yamlParse } from 'yaml';
import { parseClashYaml } from '@/parser/clash';
import { parseVless } from '@/parser/vless.parser';
import { generateMihomoConfig, collectEchDnsPolicies, nodeToMihomoProxy } from '@/generator/mihomo';
import { MIHOMO_BASE_LAYER } from '@/generator/mihomo-base';

const VLESS_WS_ECH_LINK =
  'vless://550e8400-e29b-41d4-a716-446655440000@162.159.198.1:443?' +
  'security=tls&type=ws&host=bot.wenbo.de5.net&sni=bot.wenbo.de5.net&fp=chrome' +
  '&path=%2F%3Fed%3D2560&encryption=none&alpn=' +
  '&ech=cloudflare-ech.com%2Bhttps%3A%2F%2Fdns.alidns.com%2Fdns-query#ECH-WS';

const CLASH_ECH_YAML = `proxies:
  - name: ECH-WS
    type: vless
    server: 162.159.198.1
    port: 443
    uuid: 550e8400-e29b-41d4-a716-446655440000
    udp: true
    tls: true
    servername: bot.wenbo.de5.net
    network: ws
    ws-opts:
      path: "/?ed=2560"
      headers:
        Host: bot.wenbo.de5.net
    client-fingerprint: chrome
    ech-opts:
      enable: true
      query-server-name: cloudflare-ech.com
`;

describe('ECH：链接解析与 mihomo 输出', () => {
  it('vless 链接 ech=SNI+DoH 解析并生成 ech-opts + DNS 策略', async () => {
    const node = parseVless(VLESS_WS_ECH_LINK).node!;
    expect(node.metadata?.extra?.['ech']).toBe(
      'cloudflare-ech.com+https://dns.alidns.com/dns-query'
    );

    const proxy = nodeToMihomoProxy(node);
    expect(proxy['ech-opts']).toEqual({ enable: true, 'query-server-name': 'cloudflare-ech.com' });
    expect(proxy['network']).toBe('ws');

    expect(collectEchDnsPolicies([node])).toEqual({
      'cloudflare-ech.com': ['https://dns.alidns.com/dns-query'],
      'bot.wenbo.de5.net': ['https://dns.alidns.com/dns-query'],
    });

    const cfg = yamlParse(await generateMihomoConfig([node]));
    expect(cfg.proxies[0]['ech-opts']).toEqual({
      enable: true,
      'query-server-name': 'cloudflare-ech.com',
    });
    const policy = cfg.dns['nameserver-policy'];
    expect(policy['cloudflare-ech.com']).toEqual(['https://dns.alidns.com/dns-query']);
    expect(policy['bot.wenbo.de5.net']).toEqual(['https://dns.alidns.com/dns-query']);
    // 原 geosite 策略仍保留
    expect(policy['geosite:geolocation-!cn']).toBeDefined();
  });

  it('Clash YAML 订阅 ech-opts 解析并保留', () => {
    const { nodes, errors } = parseClashYaml(CLASH_ECH_YAML);
    expect(errors).toEqual([]);
    expect(nodes).toHaveLength(1);
    const node = nodes[0];
    expect(node.metadata?.extra?.['ech']).toBe('cloudflare-ech.com');
    const proxy = nodeToMihomoProxy(node);
    expect(proxy['ech-opts']).toEqual({ enable: true, 'query-server-name': 'cloudflare-ech.com' });
    // Clash 订阅只有 query-server-name，无 DoH URL 时使用默认 AliDNS/DoH.pub
    expect(collectEchDnsPolicies([node])['cloudflare-ech.com']).toEqual([
      'https://dns.alidns.com/dns-query',
      'https://doh.pub/dns-query',
    ]);
  });

  it('非 ECH 节点不修改共享基础 DNS，也不生成 ech-opts', async () => {
    const plain = parseVless(VLESS_WS_ECH_LINK.replace(/&ech=[^#]*/, '')).node!;
    const cfg = yamlParse(await generateMihomoConfig([plain]));
    expect(cfg.proxies[0]).not.toHaveProperty('ech-opts');
    expect(cfg.dns['nameserver-policy']).toEqual(MIHOMO_BASE_LAYER.dns?.['nameserver-policy' as keyof object]);
    expect((cfg.dns['nameserver-policy'] as Record<string, unknown>)['cloudflare-ech.com']).toBeUndefined();
  });
});
