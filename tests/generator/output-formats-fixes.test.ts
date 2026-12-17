/**
 * 非 mihomo 输出格式修复回归测试：
 * - sing-box 1.14：route.default_domain_resolver（域名出站必需）
 * - sing-box ECH：tls.ech.query_server_name / config + utls 兜底
 * - Base64 链接重建：Clash 来源 ECH + REALITY support-x25519mlkem768 保留
 */
import { describe, it, expect } from 'vitest';
import { generateSingboxConfig, nodeToSingboxOutbound } from '@/generator/singbox';
import { nodeToUrl } from '@/generator/node-to-url';
import { parseClashYaml } from '@/parser/clash';
import { parseVless } from '@/parser/vless.parser';
import { Node } from '@/models/node';

function makeNode(overrides: Partial<Node> = {}): Node {
  return {
    id: 'n1',
    name: 'HK-01',
    protocol: 'vless',
    server: '162.159.198.1',
    port: 443,
    uuid: '550e8400-e29b-41d4-a716-446655440000',
    tls: true,
    sni: 'bot.wenbo.de5.net',
    transport: { type: 'ws', path: '/?ed=2560', host: 'bot.wenbo.de5.net' },
    metadata: { source: 'test', originalName: 'HK-01', tags: [], fingerprint: 'chrome' },
    version: 1,
    ...overrides,
  } as Node;
}

describe('sing-box 1.14 output fixes', () => {
  it('sets route.default_domain_resolver for domain-server outbounds', () => {
    const node = makeNode({ protocol: 'hysteria2', server: 'mys.bobvane.top', port: 44333, password: 'pw' });
    const cfg = JSON.parse(generateSingboxConfig([node]));
    expect(cfg.route.default_domain_resolver).toBe('dns-direct');
    expect(cfg.dns.servers.map((s: { tag: string }) => s.tag)).toContain('dns-direct');
    // sing-box 1.14 runtime rejects detour to an empty direct outbound
    const dnsDirect = cfg.dns.servers.find((s: { tag: string }) => s.tag === 'dns-direct');
    expect(dnsDirect.detour).toBeUndefined();
  });

  it('maps link-style ech=SNI+DoH to tls.ech.query_server_name with chrome uTLS fallback', () => {
    const node = makeNode({
      metadata: {
        source: 'vless',
        originalName: 'HK-01',
        tags: [],
        extra: { ech: 'cloudflare-ech.com+https://dns.alidns.com/dns-query' },
      },
    });
    const out = nodeToSingboxOutbound(node)!;
    expect(out.tls).toMatchObject({
      enabled: true,
      server_name: 'bot.wenbo.de5.net',
      ech: { enabled: true, query_server_name: 'cloudflare-ech.com' },
      utls: { enabled: true, fingerprint: 'chrome' },
    });
    // 生成的配置可被公式化 JSON 解析且 ech 生效
    const cfg = JSON.parse(generateSingboxConfig([node]));
    const vless = cfg.outbounds.find((o: { type: string }) => o.type === 'vless');
    expect(vless.tls.ech.query_server_name).toBe('cloudflare-ech.com');
  });

  it('maps Clash ech-opts (bare query-server-name) and ech_config', () => {
    const bare = makeNode({
      metadata: {
        source: 'clash',
        originalName: 'HK-01',
        tags: [],
        extra: { ech: 'cloudflare-ech.com' },
      },
    });
    expect((nodeToSingboxOutbound(bare)!.tls as Record<string, unknown>).ech).toEqual({
      enabled: true,
      query_server_name: 'cloudflare-ech.com',
    });

    const withConfig = makeNode({
      metadata: {
        source: 'clash',
        originalName: 'HK-01',
        tags: [],
        extra: { ech_config: 'AE9bAAAAAAAA' },
      },
    });
    expect((nodeToSingboxOutbound(withConfig)!.tls as Record<string, unknown>).ech).toEqual({
      enabled: true,
      config: 'AE9bAAAAAAAA',
    });
  });
});

describe('nodeToUrl rebuild fixes', () => {
  it('keeps ech param for Clash-sourced ECH nodes (no originalUrl)', () => {
    const yaml = `proxies:
  - name: ECH-WS
    type: vless
    server: 162.159.198.1
    port: 443
    uuid: 550e8400-e29b-41d4-a716-446655440000
    tls: true
    servername: bot.wenbo.de5.net
    network: ws
    ws-opts: {path: "/?ed=2560", headers: {Host: bot.wenbo.de5.net}}
    client-fingerprint: chrome
    ech-opts: {enable: true, query-server-name: cloudflare-ech.com}
`;
    const { nodes, errors } = parseClashYaml(yaml);
    expect(errors).toEqual([]);
    const url = new URL(nodeToUrl(nodes[0]));
    expect(url.protocol).toBe('vless:');
    const q = url.searchParams;
    expect(q.get('ech')).toBe('cloudflare-ech.com+https://dns.alidns.com/dns-query');
    expect(q.get('security')).toBe('tls');
    expect(q.get('type')).toBe('ws');
    expect(q.get('sni')).toBe('bot.wenbo.de5.net');
  });

  it('keeps reality extra fields (spx / support-x25519mlkem768) when rebuilding', () => {
    const link =
      'vless://550e8400-e29b-41d4-a716-446655440000@mys.example.com:8443?encryption=none&fp=chrome&pbk=abc&sid=5f10&sni=www.example.com&spx=%2Fspider&support-x25519mlkem768=true&security=reality&type=tcp#R';
    const node = parseVless(link).node!;
    const url = new URL(nodeToUrl(node));
    expect(url.searchParams.get('spx')).toBe('/spider');
    expect(url.searchParams.get('support-x25519mlkem768')).toBe('true');
    expect(url.searchParams.get('security')).toBe('reality');
  });
});
