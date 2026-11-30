/**
 * 实验页专用：生成一份可直接导入 Clash / mihomo 的最小完整配置。
 *
 * 只被「家宽实验」和「WARP 实验」使用，不进入项目的输出配置链路。
 * 生成结构：mixed-port + 全部 proxies + PROXY/AUTO 两个组 + MATCH 兜底。
 */
import { stringify } from 'yaml';

export function buildStandaloneMihomoConfig(
  proxies: Record<string, unknown>[]
): string {
  const names = proxies.map((p) => String(p.name));
  return stringify(
    {
      'mixed-port': 7890,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'info',
      ipv6: false,
      proxies,
      'proxy-groups': [
        { name: 'PROXY', type: 'select', proxies: ['AUTO', ...names] },
        {
          name: 'AUTO',
          type: 'url-test',
          url: 'https://www.gstatic.com/generate_204',
          interval: 300,
          tolerance: 50,
          proxies: names,
        },
      ],
      rules: ['MATCH,PROXY'],
    },
    { indent: 2, lineWidth: 0, aliasDuplicateObjects: false }
  );
}
