# 25 · 链式实验页（WARP 入口 + 家宽出口）

> 版本：v2.51.6 起。**实验功能**，只读两个实验页的数据，不进入项目节点/输出链路。

## 1. 目的

把两个独立实验页的结果组合成链式代理：

```
客户端
  → WARP 实验生成的 MASQUE 入口（负责穿墙/能通）
  → 家宽实验选中的 VPN Gate OpenVPN 出口（负责最终出口国家）
  → 目标网站
```

家宽实验、WARP 实验仍然各自独立：

- 家宽实验的「生成选中中继的 mihomo 配置」仍是纯 OpenVPN 配置；
- WARP 实验的「生成所有节点的 mihomo 配置」仍是纯 MASQUE 配置；
- 链式实验是第三份独立配置，不会改变前两者的结果。

## 2. 隔离约定

只读：

- `warp_lab:account` / `warp_lab:nodes`（WARP 入口）
- `home_lab:nodes` / `home_lab:ovpn:<id>`（家宽出口）

只写：

- `chain_lab:last_test`（最近一次链式测试结果，用于刷新后回显）

不写：

- `nodes:*`、`health:*`、`settings:*`
- 项目输出配置、代理组、国家组、调度任务

删除本页（导航、页面、JS、路由、服务）后，两个实验页不受影响。

## 3. 组合规则（v1）

- 选择一个 **WARP 入口**；
- 勾选 N 个 **家宽出口**；
- 生成 N 条链，所有链共用同一个 WARP 入口。

因此：

- 20 条链只对应 **1 个 MASQUE 隧道**；
- `AUTO` 组设置 `lazy: true`，健康检查不会同时拉起 20 条 OpenVPN；
- 实际使用时只有当前选中的那条链会建立 OpenVPN 隧道。

## 4. 页面内容

1. **组合规则**：显示当前可用的 WARP 入口数、家宽出口数；缺失时提示先去对应实验页生成。
2. **选择 WARP 入口**：下拉选择，显示名称 / H2 或 H3 / `server:port` / SNI。
3. **选择家宽出口**：
   - 国家筛选、分类筛选、仅 TCP 开关（默认开）；
   - 表格显示国家、IP、端口、协议、分类、评分、端口可达；
   - 支持全选当前筛选结果。
4. **生成 / 测试**：
   - 「生成链式配置」：下载 `chain-lab.yaml`；
   - 「测试选中链式节点」：从部署机发起端到端测试；
   - 显示上次测试通过率与时间。
5. **链式节点**：列出本次生成的链，测试后显示存活 / 失败 / 延迟 / 错误。

## 5. 生成配置结构

```yaml
mixed-port: 7890
proxies:
  - name: WARP-H3-01
    type: masque
    ...
  - name: Chain-JP-1.2.3.4-443
    type: openvpn
    ...
    mtu: 1200          # 内层 OpenVPN 套在 MASQUE(1280) 里，留出余量
    dialer-proxy: WARP-H3-01
proxy-groups:
  - name: PROXY
    type: select
    # 默认选中第一条链；AUTO 放最后，避免默认落到 AUTO 后一次拉起多条 OpenVPN
    proxies: [Chain-JP-..., Chain-US-..., JP, US, AUTO]
  - name: AUTO
    type: url-test
    lazy: true
    proxies: [Chain-JP-..., Chain-US-...]
  - name: JP
    type: select
    proxies: [Chain-JP-...]
rules:
  - MATCH,PROXY
```

- 国家组按家宽节点的 `countryShort` 生成；
- 只有 `alive` 的测试结果会显示为存活，但配置生成不依赖测试结果；
- `AUTO` 只包含链式节点，不包含纯 WARP 入口。

## 6. 链式测试

- 测试在运行本项目的机器上启动一个临时 mihomo 核心；
- 用 `/proxies/<name>/delay` 对每条链发起真实 HTTP 请求；
- 单条超时 30 秒，并发 2，单次最多测试 20 条；
- 结果分 `alive` / `failed` / `unknown`；
- 测试结束写入 `chain_lab:last_test`，刷新后回显。

> **视角**：测试只证明「部署机 → WARP → VPN Gate → 目标网站」这条路径在部署机上能通，不代表你本地宽带或墙内一定可用。

## 7. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/chain-lab/status` | WARP 入口元信息 + 家宽出口列表 + 上次测试 |
| POST | `/api/chain-lab/config` | 生成链式配置（`{ warpId, homeIds }`） |
| POST | `/api/chain-lab/test` | 启动链式测试任务 |
| GET | `/api/chain-lab/test/:jobId` | 轮询测试进度 |
| POST | `/api/chain-lab/test/:jobId/cancel` | 取消测试 |
| POST | `/api/chain-lab/clear` | 清除上次测试结果 |

## 8. 风险与限制

- VPN Gate 可能封 Cloudflare WARP 的出口 IP，部分中继链不上；
- 双层隧道对 MTU 敏感，UDP 中继更容易出问题，默认只显示 TCP；
- `type: openvpn` + `dialer-proxy` 需要较新的 mihomo（建议 >= v1.19.31）；
- 链式配置含 WARP 私钥与 OpenVPN 证书/私钥，请勿公开分享；
- 免费 WARP / VPN Gate 都面向个人实验用途，请遵守各自条款。

## 9. 移除方式

1. `public/index.html`：导航 `data-page="chain-lab"`、`#page-chain-lab`、`loadChainLab` 等 JS、`pageLabels`/`pageIcons`/命令面板中的 `chain-lab`。
2. `src/api/routes.ts`：`/api/chain-lab/*` 路由与 import。
3. `src/services/chain-lab.service.ts`。
4. `tests/services/chain-lab.test.ts`。
5. 运行 `npm run build:html`，删除残留的 `chain_lab:*` 键。
