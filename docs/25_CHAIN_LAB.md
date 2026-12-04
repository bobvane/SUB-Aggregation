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

- `chain_lab:last_test`（最近一次链式组合测试）
- `chain_lab:last_entry_test` / `chain_lab:last_exit_test`（入口/出口测试缓存）
- `chain_lab:last_config`（最近一次生成的链式节点列表，用于刷新后保留操作按钮）

不写：

- `nodes:*`、`health:*`、`settings:*`
- 项目输出配置、代理组、国家组、调度任务

删除本页（导航、页面、JS、路由、服务）后，两个实验页不受影响。

### 2.1 与两个实验页的数据共享（v2.52.4）

链式页**不维护自己的家宽/WARP 节点副本**，每次刷新都重新读取：

- WARP 入口：`warp_lab:nodes`；
- WARP 入口延迟：优先 `chain_lab:last_entry_test`；没有时复用 `warp_lab:last_scan`；
- 家宽出口：`home_lab:nodes`；
- 家宽隧道状态：直接读 `home_lab:nodes[*].tunnel`（与家宽页「测试当前列表隧道」共享）；
- `.ovpn`：`home_lab:ovpn:<id>`。

页面提供「刷新数据」按钮；窗口重新获得焦点或标签页重新可见时也会自动刷新。刷新时会清理已消失节点对应的旧测试结果和旧链式列表，并提示重新生成。

## 3. 组合规则（v1）

- 选择一个 **WARP 入口**；
- 勾选 N 个 **家宽出口**；
- 生成 N 条链，所有链共用同一个 WARP 入口。

因此：

- 20 条链只对应 **1 个 MASQUE 隧道**；
- 正常手动选一条链时，只建立当前链的 OpenVPN 隧道；
- `自动选择` 组会对链式节点做延迟测试，可能短暂建立多条 OpenVPN；不想这样就用 `手动切换` 选具体链。

## 4. 页面内容

1. **组合规则**：显示当前可用的 WARP 入口数、家宽出口数；缺失时提示先去对应实验页生成。
2. **选择 WARP 入口**：下拉选择，显示名称 / H2 或 H3 / `server:port` / SNI；点「测试全部入口」后，每个入口显示 ms 或失败状态，并按延迟从低到高排序，自动选中最低延迟入口。如果 WARP 实验只扫描、还没生成节点，链式页会显示「从扫描结果生成 WARP 节点」，点击后复用 WARP 实验的 alive 端点和 SNI 生成 `warp_lab:nodes`。
3. **选择家宽出口**：
   - 国家筛选、分类筛选、仅 TCP 开关（默认关，显示全部；UDP 中继也能看到并测试）；
   - 表格显示国家、IP、端口、协议、分类、评分、TCP 端口、隧道；
   - 支持全选当前筛选结果；
   - 单条「测试」、「测试选中出口」、「测试全部出口」（按当前筛选）。
4. **生成 / 测试**：
   - 「测试选中链式节点」：从部署机发起端到端组合测试，单次 30 秒、最多 2 次；
   - 「生成链式配置」：下载 `chain-lab.yaml`；
   - 显示三层测试状态与上次通过率。
5. **链式节点**：列出本次生成的链；每条支持「测试」「复制」「删除」：
   - 测试只测这一条 WARP → OpenVPN 链；
   - 复制输出该链的 WARP 入口 + OpenVPN 节点 YAML；
   - 删除会从当前列表与勾选中移除，并重新生成/持久化列表；
   - 删除最后一条时同时清空 `lastTest` 与 `lastConfig`，避免旧测试记录把节点重新显示出来；
   - 列表持久化在 `chain_lab:last_config`，刷新页面后按钮仍然可用。

## 5. 生成配置结构

```yaml
mixed-port: 7890
# v2.51.9：与主输出配置共用 MIHOMO_BASE_LAYER
dns: ...
tun: ...
sniffer: ...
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
  - 节点选择
  - 手动切换（只列 Chain-*）
  - 自动选择（只列 Chain-*）
  - 国外媒体
  - YouTube
  - Google服务
  - 漏网之鱼
  - GLOBAL
rules:
  - GEOSITE,youtube,YouTube
  - GEOSITE,google,Google服务
  - GEOSITE,netflix,国外媒体
  - GEOSITE,disney,国外媒体
  - GEOSITE,hbo,国外媒体
  - GEOSITE,primevideo,国外媒体
  - MATCH,漏网之鱼
```

- 配置模板与 WARP/家宽实验一致；
- `自动选择` / `手动切换` 只包含链式节点，**不包含 WARP 入口**；
- WARP 入口只作为链式节点的 `dialer-proxy`；
- 国家信息仍显示在页面表格里，但不再生成单独的国家策略组；
- 只有 `alive` 的测试结果会显示为存活，但配置生成不依赖测试结果。

## 6. 三层测试（v2.52.0）

链式页拆成三层，分别可测：

1. **测试入口**：只启动选中的 WARP MASQUE 节点，15 秒超时；
2. **测试选中出口**：只启动选中的家宽 OpenVPN 节点，30 秒超时；
3. **测试选中链式节点**：WARP → OpenVPN 端到端，单次 30 秒、最多 2 次（总约 60 秒）。mihomo 的 `/proxies/:name/delay` 把 `timeout` 按 int16 解析，最大 32767；传 35000/60000 会返回 400 `Body invalid`，所以单次固定 30000 并在代码里 clamp。

- 测试在部署机上启动临时 mihomo 核心；
- 临时核心使用最小配置：禁用 TUN/sniffer，DNS 只用简单 redir-host，避免与部署机现有 Clash/TUN 或 53 端口冲突；
- 上一个核心真正退出后才启动下一个，避免连续测试第 2/3 个报「测速核心启动失败」；
- 用 `/proxies/<name>/delay` 发起真实 HTTP 请求；
- 并发 2，单次最多 20 个；
- 结果分 `alive` / `failed` / `unknown`；
- 单条链测试按节点名合并到 `chain_lab:last_test`，不会清空其它链的记录；
- 出口测试结果会回写 `home_lab:nodes[*].tunnel`；
- 结果分别写入 `chain_lab:last_entry_test`、`chain_lab:last_exit_test`、`chain_lab:last_test`。

> **视角**：测试只证明「部署机 → WARP → VPN Gate → 目标网站」这条路径在部署机上能通，不代表你本地宽带或墙内一定可用。部署机在中国大陆时，出口测试通常全部失败，这是环境限制。

## 7. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/chain-lab/status` | WARP 入口元信息 + 家宽出口列表 + 上次三层测试 |
| POST | `/api/chain-lab/config` | 生成链式配置（`{ warpId, homeIds }`） |
| POST | `/api/chain-lab/test-entry` | 测试 1 个 WARP 入口 |
| POST | `/api/chain-lab/test-exits` | 测试选中的家宽出口 |
| POST | `/api/chain-lab/test` | 测试链式组合 |
| GET | `/api/chain-lab/test/:jobId` | 轮询测试进度（三层共用） |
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
