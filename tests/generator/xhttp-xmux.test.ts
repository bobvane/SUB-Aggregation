/**
 * edgetunnel/优选订阅 XHTTP 节点：extra JSON 里的 xmux 连接复用设置 → mihomo reuse-settings。
 */
import { describe, it, expect } from 'vitest';
import { parseVless } from '@/parser/vless.parser';
import { nodeToMihomoProxy } from '@/generator/mihomo';

function makeLink(extraObj: Record<string, unknown>) {
  const extra = encodeURIComponent(JSON.stringify(extraObj));
  return (
    'vless://550e8400-e29b-41d4-a716-446655440000@104.17.22.231:443?' +
    `security=tls&type=xhttp&mode=stream-one&host=bot.wenbo.de5.net&sni=bot.wenbo.de5.net` +
    `&path=%2F%3Fed%3D2560&alpn=h3&fp=chrome&encryption=none&extra=${extra}#t`
  );
}

describe('XHTTP xmux → mihomo reuse-settings', () => {
  it('xPaddingObfsMode 等 camelCase 与 xmux 一起映射', () => {
    const node = parseVless(
      makeLink({
        xPaddingObfsMode: true,
        xPaddingMethod: 'tokenish',
        xPaddingPlacement: 'queryInHeader',
        xPaddingHeader: 'a57ae9',
        xPaddingKey: '_16543b',
        xmux: {
          maxConnections: 4,
          maxConcurrency: 0,
          cMaxReuseTimes: 0,
          hMaxRequestTimes: '500-800',
          hMaxReusableSecs: '1200-1800',
          hKeepAlivePeriod: 0,
        },
      })
    ).node!;
    const proxy = nodeToMihomoProxy(node);
    expect(proxy.alpn).toEqual(['h3']);
    expect(proxy['xhttp-opts']).toMatchObject({
      path: '/?ed=2560',
      host: 'bot.wenbo.de5.net',
      mode: 'stream-one',
      'x-padding-obfs-mode': true,
      'x-padding-method': 'tokenish',
      'x-padding-placement': 'queryInHeader',
      'x-padding-header': 'a57ae9',
      'x-padding-key': '_16543b',
      'reuse-settings': {
        'max-connections': '4',
        'max-concurrency': '0',
        'c-max-reuse-times': '0',
        'h-max-request-times': '500-800',
        'h-max-reusable-secs': '1200-1800',
      },
    });
    // hKeepAlivePeriod: 0 不输出（保持 mihomo 默认）
    expect((proxy['xhttp-opts'] as Record<string, unknown>)['reuse-settings']).not.toHaveProperty(
      'h-keep-alive-period'
    );
  });

  it('无 xmux 时不生成 reuse-settings', () => {
    const node = parseVless(makeLink({ xPaddingObfsMode: true, xPaddingMethod: 'tokenish' })).node!;
    const xo = nodeToMihomoProxy(node)['xhttp-opts'] as Record<string, unknown>;
    expect(xo).not.toHaveProperty('reuse-settings');
  });
});
