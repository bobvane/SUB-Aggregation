/**
 * 实验页专用：生成一份可直接导入 Clash / mihomo 的完整配置。
 *
 * v2.51.9 起与项目主输出配置共用 `MIHOMO_BASE_LAYER`（DNS/TUN/sniffer/geox/ntp），
 * 并采用主输出同款策略组与规则。WARP / 家宽 / 链式三个实验页都走这一份模板，
 * 避免实验页各自维护一套配置导致行为不一致。
 */
import { stringify } from 'yaml';
import { MIHOMO_BASE_LAYER } from '@/generator/mihomo-base';

export interface LabMihomoOptions {
  /**
   * 可被用户选择的出口节点名。
   * 链式配置的 proxies 里还有 WARP 入口，但它不是出口，不能进 AUTO/手动切换。
   */
  selectableNames?: string[];
  /** 手动切换组的默认节点；缺省取第一个出口 */
  defaultName?: string;
}

export function buildLabMihomoConfig(
  proxies: Record<string, unknown>[],
  options: LabMihomoOptions = {}
): string {
  if (proxies.length === 0) throw new Error('没有可用的节点');
  const allNames = proxies.map((p) => String(p.name));
  const requested = Array.isArray(options.selectableNames) && options.selectableNames.length > 0
    ? options.selectableNames
    : allNames;
  const selectable = requested.filter(
    (name, index, arr) => allNames.includes(name) && arr.indexOf(name) === index
  );
  const exitNames = selectable.length > 0 ? selectable : allNames;
  const defaultName =
    options.defaultName && exitNames.includes(options.defaultName)
      ? options.defaultName
      : exitNames[0];

  const groups: Record<string, unknown>[] = [
    {
      name: '节点选择',
      type: 'select',
      'default-selected': '自动选择',
      proxies: ['自动选择', '手动切换', 'DIRECT'],
    },
    {
      name: '手动切换',
      type: 'select',
      'default-selected': defaultName,
      proxies: exitNames,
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
      proxies: exitNames,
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
  ];

  return stringify(
    {
      'mixed-port': 7890,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'info',
      ...MIHOMO_BASE_LAYER,
      proxies,
      'proxy-groups': groups,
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

/** @deprecated 使用 buildLabMihomoConfig；保留旧名字兼容已有调用。 */
export const buildStandaloneMihomoConfig = buildLabMihomoConfig;
