# 24 · 家宽实验（独立模块）

> 版本：v2.50.9 起（v2.51.0 补充连接方式说明）。**实验功能**，与节点列表 / 输出配置 / WARP 实验页完全隔离。

## 1. 目的

从 **VPN Gate** 的免费中继列表拉取节点，做两件事：

1. **端口连通**：测试中继的 TCP 端口是否可达；
2. **住宅评分**：用 ip-api + ipapi.is 的 ASN/ISP/hosting/mobile 等信号，
   给出 `住宅 / 疑似住宅 / 机房 / 代理 / 未知` + 置信度 + 理由。

页面只负责「看和测」，不把节点并入项目主链路。

## 2. 隔离约定（重要）

本模块**只**读写以下 KV 键：

- `home_lab:settings`（启用开关、源地址、间隔 1-24 小时、上次拉取/错误）
- `home_lab:nodes`（解析后的中继列表）
- `home_lab:intel:<ip>`（IP 情报缓存，7 天 TTL）

不写入、不读取：

- `nodes:*` / `health:*` / `settings:*`
- 输出配置、代理组、国家组、调度任务
- WARP 实验页的 `warp_lab:*`

因此删除本页（导航、页面、JS、路由、服务）后，项目回到原状。

## 3. 数据来源

VPN Gate 公开 CSV：

```
https://www.vpngate.net/api/iphone/
```

字段：

```
HostName, IP, Score, Ping, Speed, CountryLong, CountryShort,
NumVpnSessions, Uptime, TotalUsers, TotalTraffic,
LogType, Operator, Message, OpenVPN_ConfigData_Base64
```

- 从 `OpenVPN_ConfigData_Base64` 解出 `.ovpn`，提取 `remote IP port` 与 `proto tcp/udp`；
- 按 `CountryShort` 支持国家筛选；
- 单次最多保留 300 个中继，按 `Score` 截断。

### 3.1 连接方式（重要）

- 这些中继是 **VPN Gate 的 OpenVPN**，**不是 HTTP/SOCKS5 代理**；
- **不需要用户名/密码**：认证信息在 `.ovpn` 配置的 `<ca> / <cert> / <key> / tls-auth` 里；
- 表里的「连接方式」是 OpenVPN 的底层传输：`OpenVPN · TCP` / `OpenVPN · UDP`；
- **中国大陆直连通常不通**：VPN Gate 是 OpenVPN 中继，国内网络到这些中继大概率被阻断。本页生成的是「中继本身」的配置，不是穿墙方案；要在国内使用，请先到「WARP 实验」生成入口，再到「链式实验」组合。
- 刷新时会为每条中继保存 `.ovpn`，页面「配置」按钮可复制，用 OpenVPN 客户端或 mihomo `type: openvpn` 导入即可使用（无需用户名/密码）。
- v2.52.0 起支持 **OpenVPN 隧道测试**（不只是 TCP 端口探测）；测试从部署机发起，国内部署时可能全部失败，这是环境限制。

## 3.2 生成 mihomo 配置

- 在中继列表勾选若干条（支持全选），点「生成选中中继的 mihomo 配置」；
- 服务端把选中的 `.ovpn` 转成 `type: openvpn`，并复用主输出配置模板（v2.51.9）：
  `MIHOMO_BASE_LAYER`（DNS/TUN/sniffer/geox/ntp）+ `节点选择` / `手动切换` / `自动选择` / `国外媒体` / `YouTube` / `Google服务` / `漏网之鱼` / `GLOBAL` + GEOSITE 规则；
- 下载 `home-lab.yaml`，可直接导入 Clash / mihomo；
- 只导出勾选项，不是全部；`.ovpn` 缺失时会先从源补一次。
- 源 `.ovpn` 带 `<tls-auth>` / `<tls-crypt>` / `<tls-crypt-v2>` 时会原样带出；当前 VPN Gate `/api/iphone/` 快照（2026-11-30）97 个 profile **均不含** `tls-auth`。没有的不要硬加，否则握手会被丢弃。
- 建议 mihomo >= v1.19.31（修复 `tls-auth` HMAC 摘要问题）。

## 3.3 TCP 端口 / 隧道测试（v2.52.0）

列表现在区分两列：

- `TCP 端口`：只证明端口开着，不代表 OpenVPN 能握手；
- `隧道`：用 mihomo 实际建立 `type: openvpn` 隧道并请求测试 URL。

操作：

- 单条「TCP」：只测 TCP 端口；
- 单条「隧道」：只测这一条 OpenVPN 隧道；
- 顶部「测试 TCP 端口」：批量测端口；
- 顶部「测试当前列表隧道」：批量测隧道，单次最多 20 条。

隧道结果写入 `home_lab:nodes[*].tunnel`，刷新后仍保留。测试从部署机发起，只代表部署机视角。

## 4. 住宅评分

先调 **ip-api.com** 批量接口：

```
status,country,countryCode,isp,org,as,asname,mobile,proxy,hosting,query
```

再对前 60 个未缓存 IP 调 **ipapi.is** 做二次确认：

```
is_datacenter,is_vpn,is_proxy,is_tor,company.type,asn.type
```

判定顺序（命中即停）：

| 条件 | 结果 |
|---|---|
| `is_datacenter=true` / `hosting=true` / `company.type=hosting` | 机房（90%+） |
| `is_vpn` / `is_proxy` / `proxy=true` | 代理/VPN（85%） |
| `mobile=true` | 住宅（80%） |
| 主机名 `public-vpn-*` | 机房（70%） |
| ASN 属于常见机房列表 | 机房（75%） |
| ISP/AS 命中机房关键词 | 机房（72%） |
| ISP/AS 命中家宽关键词 | 疑似住宅（65%） |
| 没有足够信号 | 未知（0-25%） |

> 与 xehn 的区别：xehn 在没有信号时默认 `residential`；本页判 `unknown`，避免虚高。

## 5. 调度

- 总开关关闭：`maybeFetchHomeLab` 直接返回，不拉取；
- 开启后：由项目每分钟 cron 调用，按 `intervalHours`（默认 1 小时，可填 1-24）判断是否到点；
- 用 `lastAttemptAt` 防抖：失败后不会每分钟重试；
- 手动「立即拉取」不受间隔限制。

## 6. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/home-lab/status` | 设置 + 中继列表 + 默认值 |
| GET | `/api/home-lab/ovpn/:id` | 读取单条中继的 `.ovpn`（含证书/私钥，需登录） |
| POST | `/api/home-lab/settings` | 更新总开关 / 源地址 / 间隔 |
| POST | `/api/home-lab/fetch` | 立即拉取（敏感操作限流） |
| POST | `/api/home-lab/config` | 生成选中中继的完整 mihomo 配置（`{ ids }`） |
| POST | `/api/home-lab/test` | 测试单个中继的端口连通 |
| POST | `/api/home-lab/test-all` | 测试全部（并发 12） |
| POST | `/api/home-lab/clear` | 清除设置、列表、情报缓存 |

## 7. 当前限制

- v1 只做 **TCP 端口可达**；UDP 中继不能用 TCP 探测，显示「UDP（需隧道）」，用「配置」复制 `.ovpn` 连接。
- 本页不运行 OpenVPN 隧道/握手/测速；后续再加。
- VPN Gate 中继质量参差、寿命短；可按需把间隔调到 6-24 小时，默认 1 小时。
- 「住宅」是启发式评分，不是 100% 证明；页面会显示置信度与理由。
- 免费情报接口有额度/限流；失败时保留 ip-api 结果，不阻塞列表。

## 8. 移除方式

1. `public/index.html`：导航 `data-page="home-lab"`、`#page-home-lab`、`loadHomeLab` 等 JS、`pageLabels` 与命令面板条目。
2. `src/api/routes.ts`：`/api/home-lab/*` 路由与 import。
3. `src/services/home-lab.service.ts`。
4. `src/app.ts`：`* * * * *` cron 里的 `maybeFetchHomeLab` 调用。
5. `tests/services/home-lab.test.ts`。
6. 运行 `npm run build:html`，删除残留的 `home_lab:*` 键（或先在页面点“清除”）。
