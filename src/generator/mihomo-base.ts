/**
 * Mihomo 专业配置基础层（与主输出配置共用）
 *
 * 从 `mihomo.ts` 抽出，避免 WARP/家宽/链式实验页为了复用 DNS/TUN 模板
 * 而 import 整个节点模型与分流生成器。
 *
 * geox-url / ntp / tun / sniffer / dns 五大块，忠实还原专业配置的可运行架构。
 * 唯一适配：dns 段原引用 qichiyuhub 第三方 rule-set（fakeipfilter_cn/!cn），
 * 按设计改为本项目 MetaCubeX 原生 geosite 快捷式。
 * TUN route-exclude-address-set 原引用 cn_ip rule-provider，项目用原生 GEOIP,CN 快捷式替代。
 * 另吸收 unified-delay / tcp-concurrent / profile(store-selected+store-fake-ip)。
 * 不吸收：external-controller/secret/external-ui、authentication、bind-address。
 */
export const MIHOMO_BASE_LAYER: Record<string, unknown> = {
  'unified-delay': true,
  'tcp-concurrent': true,
  // DNS 防泄露：顶层 ipv6:false（对齐 Perfect-Rules）—— 内核不使用 IPv6：不做 AAAA 解析、
  // 不建 IPv6 出站，避免 IPv6 侧绕过 TUN 直连导致 DNS/IP 双泄漏。
  ipv6: false,
  'geox-url': {
    // 四项同源 CDN（jsdelivr testingcf）。geox-url 只是 URL 对照表，不会主动下载，
    // 仅当内核工作目录缺失对应文件时才按此表获取；内核默认源全是 github.com，国内常超时。
    geoip: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat',
    geosite: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat',
    // mmdb 用内核自身的默认文件 geoip.metadb（含国家+ASN，比 GeoLite2-Country 数据更全），
    // 只换下载域名 → 内容与内核默认完全一致，兼容性最保险。
    mmdb: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.metadb',
    asn: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/GeoLite2-ASN.mmdb',
  },
  ntp: {
    enable: true,
    'write-to-system': true,
  },
  tun: {
    enable: true,
    stack: 'mixed', // 内核 >v1.19.31 可改 mips 自研协议栈，性能更佳
    'dns-hijack': ['any:53', 'tcp://any:53'],
    'auto-route': true,
    'auto-redirect': true,
    'auto-detect-interface': true,
    'route-exclude-address-set': ['GEOIP,CN'],
    'strict-route': true, // DNS 防泄露：严格路由，堵住系统/网卡侧路由绕过
    mtu: 1280,
  },
  sniffer: {
    enable: true,
    'override-destination': true,
    'force-dns-mapping': true,
    'parse-pure-ip': true,
    sniff: {
      HTTP: { ports: [80, '8080-8880'] },
      TLS: { ports: [443, 8443] },
      QUIC: { ports: [443, 8443] },
    },
    'skip-domain': ['Mijia Cloud', '+.push.apple.com'],
  },
  dns: {
    enable: true,
    'cache-algorithm': 'arc',
    listen: '0.0.0.0:53', // DNS 防泄露：显式监听，配合 dns-hijack 接管系统 DNS
    ipv6: false,
    'enhanced-mode': 'fake-ip',
    'fake-ip-ttl': 1,
    'fake-ip-range': '198.18.0.0/16',
    'fake-ip-filter-mode': 'blacklist',
    'default-nameserver': ['223.5.5.5', '119.29.29.29'],
    'proxy-server-nameserver': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
    'direct-nameserver': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
    'nameserver-policy': {
      'geosite:cn,private,microsoft@cn,apple@cn,steam@cn': [
        'https://dns.alidns.com/dns-query#disable-qtype-65=true',
        'https://doh.pub/dns-query#disable-qtype-65=true',
      ],
      'geosite:geolocation-!cn': ['https://8.8.8.8/dns-query#漏网之鱼&disable-qtype-65=true'],
    },
    nameserver: ['https://8.8.8.8/dns-query#漏网之鱼&ecs=223.5.5.0/24'],
    fallback: [
      // DNS 防泄露：境外双备（走项目兜底组「漏网之鱼」代理），避免 8.8.8.8 单点
      'https://cloudflare-dns.com/dns-query#漏网之鱼',
      'https://dns.google/dns-query#漏网之鱼',
    ],
    'fallback-filter': {
      geoip: true,
      'geoip-code': 'CN',
      // 国外常用站强制只走 fallback（境外解析），防境外域名被国内解析污染/泄露
      domain: [
        '+.google.com',
        '+.googleapis.com',
        '+.googlevideo.com',
        '+.youtube.com',
        '+.github.com',
        '+.openai.com',
        '+.chatgpt.com',
        '+.anthropic.com',
        '+.claude.ai',
      ],
    },
    'fake-ip-filter': [
      // DNS 防泄露：仅排除必须拿真实 IP 的最小集（局域网/本地、NTP、Apple 推送与激活检测、
      // 系统连通性探测），其余全部走 fake-ip → TUN 全接管。
      '+.lan',
      '+.local',
      '+.localhost',
      '+.home.arpa',
      'time.*.com',
      'time.*.gov',
      'pool.ntp.org',
      '+.push.apple.com',
      'mesu.apple.com',
      'swscan.apple.com',
      'captive.apple.com',
      'connectivitycheck.gstatic.com',
      'connectivitycheck.android.com',
      'www.msftconnecttest.com',
      'www.msftncsi.com',
    ],
  },
  profile: {
    'store-selected': true,
    'store-fake-ip': true,
  },
};
