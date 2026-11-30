# 更新日志

## v2.52.0 — 2026-11-30

家宽/链式实验：明确国内直连限制，新增入口、出口、组合三层测试。

- 家宽实验顶部新增「中国国内直连提示」：VPN Gate 是 OpenVPN 中继，国内直连通常不通；生成的是中继本身配置，不是穿墙方案。
- 家宽列表把「端口可达」拆成 `TCP 端口` 与 `隧道` 两列；新增单条「隧道」测试与「测试当前列表隧道」。
- 新增 OpenVPN 隧道测试：用 mihomo 实际建立 `type: openvpn` 隧道并请求测试 URL，结果回写 `home_lab:nodes[*].tunnel`。
- 链式实验新增「测试入口」「测试选中出口」「测试选中链式节点」三层按钮；分别显示 WARP 入口、家宽出口、最终组合状态。
- 链式页出口表格新增 `隧道` 状态和单条测试按钮；出口测试结果同样回写家宽节点。
- 新增接口：`/api/home-lab/test-tunnel*`、`/api/chain-lab/test-entry`、`/api/chain-lab/test-exits`；测试任务复用同一套 job，带 `kind: warp|home|chain`。
- 测试结果持久化：`chain_lab:last_entry_test`、`chain_lab:last_exit_test`、`chain_lab:last_test`。

## v2.51.9 — 2026-11-30

家宽实验、链式实验的 mihomo 配置改为与 WARP/主输出同一套模板；WARP 默认 SNI 改为 `www.apple.com`。

- 新增 `buildLabMihomoConfig`（`src/services/lab-mihomo.service.ts`），三个实验页统一复用 `MIHOMO_BASE_LAYER`（DNS/TUN/sniffer/geox/ntp）与主输出策略组/规则。
- 家宽实验 `home-lab.yaml`：从精简 `PROXY/AUTO` 改为 `节点选择` / `手动切换` / `自动选择` / `国外媒体` / `YouTube` / `Google服务` / `漏网之鱼` / `GLOBAL`，并带 GEOSITE 规则。
- 链式实验 `chain-lab.yaml`：同样使用主输出模板；`自动选择` / `手动切换` 只包含链式节点，WARP 入口只作为 `dialer-proxy`，不会混进出口组。
- WARP 实验 SNI 默认改为 `www.apple.com`；下拉顺序：`www.apple.com` → `www.bing.com` → `cdn.jsdelivr.net` → 其他。
- 三个实验页配置均用 `mihomo -t` 校验通过。

## v2.51.8 — 2026-11-30

WARP 实验配置改用项目主输出配置同一套 mihomo 基础框架。

- 新增 `src/generator/mihomo-base.ts`，把主输出配置的 `BASE_LAYER`（DNS/TUN/sniffer/geox-url/ntp/profile）抽成独立模块，主输出与 WARP 实验共用，避免两份模板漂移。
- `warp-lab.yaml` 不再使用精简模板，改为完整 BASE_LAYER：
  - `dns.enable: true`，fake-ip，境外 DNS 通过 `#漏网之鱼` 走代理解析，避免污染；
  - `tun.enable: true`，`stack: mixed`，`mtu: 1280`，`dns-hijack` + `strict-route` + `GEOIP,CN` 排除；
  - `sniffer`、`geox-url`、`ntp`、`profile.store-selected/store-fake-ip`。
- 策略组改成主输出同款命名：`节点选择` / `手动切换` / `自动选择` / `国外媒体` / `YouTube` / `Google服务` / `漏网之鱼` / `GLOBAL`。
- 规则：`GEOSITE,youtube,YouTube`、`GEOSITE,google,Google服务`、Netflix/Disney/HBO/PrimeVideo → `国外媒体`，`MATCH,漏网之鱼`。
- `自动选择` 使用 `https://www.gstatic.com/generate_204`、`timeout: 15000`、`expected-status: 204`、`max-failed-times: 3`。
- 生成配置已用 `mihomo -t` 校验通过（GeoSite 正常加载）。

## v2.51.7 — 2026-11-30

WARP 实验配置按 ClashMi 模板补全：DNS、TUN、15 秒握手、自动组。

- `warp-lab.yaml` 新增 `dns`（fake-ip + 国内 DNS + 境外 fallback）与 `tun`（gVisor、MTU 1280、DNS hijack），并打开 `ipv6`、`unified-delay`、`tcp-concurrent`。
- MASQUE 节点与扫描临时配置的 `handshake-timeout` 从 5 秒改为 15 秒；扫描单次超时从 5 秒改为 15 秒，重试从 3 次改为 2 次。原因是 5 秒会把大量其实能通的节点误判为失败。
- `AUTO` 组改为 `include-all: true` + `exclude-type: direct`；`PROXY` 组显式列出所有节点，方便手动选择。
- 生成配置已用 `mihomo -t` 校验通过。
- ClashMi 自己管理 TUN 时，可能仍以 ClashMi 的 TUN 设置为准；请把 ClashMi TUN MTU 从默认 4064 改为 1280。

## v2.51.6 — 2026-11-30

新增独立「链式实验」页：WARP 入口 + 家宽出口。

- 新页面放在导航最后，读取 WARP 实验与家宽实验已生成的节点；两个实验页仍保持独立，各自生成的配置不是链式。
- 组合规则：1 个 WARP 入口 × 选中的 N 个家宽出口 = N 条链；所有链共用同一个 WARP 入口，只建立 1 条 MASQUE 隧道。
- 生成 `chain-lab.yaml`：WARP `type: masque` + 家宽 `type: openvpn` + `dialer-proxy`；按国家生成选择组，`AUTO` 组 `lazy: true` 避免健康检查同时拉起 N 条 OpenVPN。
- 支持部署机端到端链式测试：单次最多 20 条、单条 30 秒、并发 2；结果写入 `chain_lab:last_test`，刷新后回显。
- 家宽服务抽出 `loadHomeLabOpenVpnProxies`，家宽页与链式页共用同一份 `.ovpn` 解析。
- 链式页只读 `warp_lab:*` / `home_lab:*`，不写 `nodes:*`、`health:*`、`settings:*` 或输出配置。

## v2.51.5 — 2026-11-30

WARP 实验：SNI 默认改为 `speed.cloudflare.com`，验证结果直接显示通过率。

- 默认 SNI 从 `consumer-masque.cloudflareclient.com` 改为 `speed.cloudflare.com`；页面改为下拉预设 + 自定义，旧值不再提供，升级时自动迁回推荐值。
- 验证结果新增总通过率、H3 / H2 通过率、最快延迟、本次 SNI；刷新后回显上次结果，方便对比换 SNI 前后的差异。
- 任务弹窗与实时日志同步显示通过率。
- 仍只使用官方端点，不接第三方端点。

## v2.51.4 — 2026-11-30

家宽实验：确认 `tls-auth` / `tls-crypt` 的提取与生成，并给出数量提示。

- 生成器在源 `.ovpn` 带 `<tls-auth>` 时输出 `tls-auth` + `key-direction`；带 `<tls-crypt>` / `<tls-crypt-v2>` 时也原样带出。
- 生成结果统计 `tls-auth` / `tls-crypt` 数量，页面 toast 显示，便于确认源里到底有没有。
- 实测当前 VPN Gate `/api/iphone/` 的 97 个 profile **均不含** `tls-auth`；不要给没有该块的源硬塞静态密钥，否则握手会被服务端丢弃。
- 建议 mihomo >= v1.19.31（修复 `tls-auth` HMAC 摘要问题）。

## v2.51.3 — 2026-11-30

实验页改为「勾选后生成完整 mihomo 配置」。

- **家宽实验**：中继列表新增勾选 / 全选；「生成选中中继的 mihomo 配置」只导出勾选项，生成完整配置（`proxies` + `PROXY/AUTO` 组 + `MATCH`）。
- **WARP 实验**：已生成节点右侧新增「生成所有节点的 mihomo 配置」，导出全部 masque 节点。
- **新增** `lab-mihomo.service` 统一生成实验页的标准配置；不进入项目输出链路。
- 家宽导出会把 `.ovpn` 转成 `type: openvpn`（`ca/cert/key/tls-auth` 等字段），可直接导入 Clash。

## v2.51.2 — 2026-11-30

修复家宽实验「配置」在旧数据上 404。

- 升级前拉取的节点列表没有 `home_lab:ovpn:*` 缓存；点「配置」时服务端按需从源补取并缓存。
- 错误提示改为：可能是旧数据或中继已消失，请点「立即拉取」刷新。
- UI 的 `.ovpn` 请求超时放宽到 45s（按需补取需要一次源拉取）。

## v2.51.1 — 2026-11-30

家宽实验：UDP 中继的使用方式 + `.ovpn` 复制。

- 列表操作列新增「配置」：复制该中继的 `.ovpn`（含证书/私钥），可用 OpenVPN 客户端或 mihomo `type: openvpn` 导入。
- `.ovpn` 按节点 id 单独存 `home_lab:ovpn:<id>`，列表 JSON 不膨胀；刷新时同步清理旧配置。
- UDP 中继不再显示「测试」（TCP 端口探测不适用），显示「UDP（需隧道）」，用 `.ovpn` 连接。
- 页面说明补充：无需用户名/密码，认证在证书里；v1 不做 OpenVPN 隧道/测速。

## v2.51.0 — 2026-11-30

家宽实验：明确 VPN Gate 是 OpenVPN，不是 HTTP/SOCKS5。

- 列表「协议」列改为「连接方式」，显示 `OpenVPN · TCP` / `OpenVPN · UDP`。
- 页面说明补充：无需用户名/密码，认证在 `.ovpn` 证书里；v1 只做端口探测，暂不提供 `.ovpn` 下载/连接。
- 文档同步：`docs/24_HOME_LAB.md` 增加「连接方式」说明。

## v2.50.9 — 2026-11-27

新增独立的「家宽实验」页（VPN Gate + 住宅评分，不接入项目主链路）。

- **数据源**：VPN Gate 公开 CSV（默认 `https://www.vpngate.net/api/iphone/`），解析 IP / 端口 / 协议 / 国家 / 运营商 / OpenVPN 配置。
- **住宅评分**：ip-api 批量 + ipapi.is 二次确认；输出 `住宅 / 疑似住宅 / 机房 / 代理 / 未知` + 置信度 + 理由；没有信号判 `unknown`，不默认住宅。
- **调度**：总开关 + 间隔（默认 12 小时，可选 6/12/24/48）；关闭时不拉取；失败用 `lastAttemptAt` 防抖。
- **连通**：v1 做 TCP 端口可达测试（单个/全部）；OpenVPN 隧道与测速后续再加。
- **隔离**：只读写 `home_lab:*`，不进入节点列表 / 输出 / health / settings / WARP 实验。
- **UI**：新页面放在 WARP 实验之前；命令面板与面包屑同步。

## v2.50.8 — 2026-11-27

确定 **masque 不做国家码**，并从 IP 归属地管线彻底排除。

- **结论**：WARP 出口的物理位置（`colo`）与 GeoIP 国家经常不一致；GeoIP 还常跟随用户所在国，而不是机房所在国。masque 无法可靠打国家码。
- **节点列表**：`smartRename` / 地理分组继续把 masque 归入「其他」，名称降级为 `MASQUE-xx`。
- **IP-geo**：`prewarmIpGeo`、`geo-redetect`、每分钟重试、`countUnlocatedGeo` 全部跳过 masque 的 `server`，避免把 anycast 入口 IP 的国家写回缓存/统计。
- **API**：`/api/nodes` 对 masque 强制返回空 `country`；输出国家组过滤中，masque 未锁定时一律排除。
- **新增**：`geoLookupServers()` 统一提取参与 IP 归属地查询的 server。

## v2.50.7 — 2026-11-27

WARP 实验页：协议 / 端口选项按内容自适应宽度，不再折成两行。

- H2 / H3 与端口选项改用 `.warp-opt`：`white-space: nowrap` + `flex: 0 0 auto`，宽度随字数。
- 行间距调整为 `10px 18px`（协议）与 `10px 14px`（端口），换行时更整齐。

## v2.50.6 — 2026-11-27

快速跳转（⌘K / Ctrl+K）补上 WARP 实验页。

- 命令面板新增「WARP 实验」入口，位置与侧栏导航一致（设置之后）。
- 图标复用侧栏闪电图标，搜索「WARP」「实验」均可命中。

## v2.50.5 — 2026-11-27

为 MASQUE 节点并入节点列表做准备（不改变 WARP 实验页隔离）。

- **模型**：`NodeProtocol` 增加 `masque`，新增 masque 专用字段（密钥、隧道 IP、h2/h3、UDP、拥塞控制、ip-stack、握手超时）。
- **解析**：Clash YAML 支持 `type: masque`（H2/H3）；同时修正白名单只有 4 种协议、导致 hysteria2/tuic/wireguard/anytls 的 Clash YAML 被误杀的问题。
- **指纹**：masque 追加 `network`（h2/h3）与 SNI，避免同一 Cloudflare 端点的 H2/H3 在入库去重时互相覆盖。
- **生成**：`nodeToMihomoProxy` 输出完整 masque 字段；核心测速沿用同一映射，自动可用。
- **国家码**：暂不处理（`server` 是 anycast 入口，不能代表出口）；masque 先归入「其他」，名字降级为 `MASQUE-xx`，等出口国家方案确定后再补。
- **UI**：协议标签、筛选、仪表盘识别 MASQUE H2 / H3。
- **其他输出**：sing-box / v2ray 不支持 masque，按“客户端不认识就跳过”处理，不额外提示。

## v2.50.4 — 2026-11-27

WARP 实验页：端点自动发现 + 存活验证 + SNI 弹窗。

- **端点发现**：不再让用户填 IP。H3 固定验证 `162.159.198/199` 的 `.1/.2`；H2 在 `198.0/24`、`199.0/24` 里采样（默认每个 /24 采 8 个），候选来自网段规则而不是一份会过期的清单。
- **存活验证**：一个 mihomo 核心 + N 个 masque 代理条目，通过 `/proxies/<name>/delay` 发起真实 HTTP 请求，失败重试 3 次；结果分「存活 / 失败 / 不确定」，只有存活的端点能生成节点。
- **任务窗口**：复用节点页任务弹窗，显示真实进度、实时日志、存活/失败/不确定计数，支持取消；结束后保留汇总与存活列表。
- **协议与端口**：H2 / H3 与 7 个端口可勾选，组合数上限 150；默认只测 443。
- **SNI**：默认只读展示官方值；点「修改」打开弹窗，可自定义或恢复默认，并明确提示 Cloudflare 官方建议保持默认。
- **验证口径**：从运行本项目的机器发起，只证明端点「活着、能传数据」，**不保证中国墙内可用**；界面与文档均明确标注。
- **隔离不变**：仍只读写 `warp_lab:*`，不进入节点列表、输出配置、健康数据或设置。

## v2.50.3 — 2026-11-25

新增独立的 WARP 实验页（不接入节点列表/输出）。

- **注册 MASQUE 设备**：匿名向 Cloudflare 注册 WARP 设备（两步：占位 WireGuard → ECDSA/masque），保存到独立的 `warp_lab:*`。
- **生成 MASQUE 节点**：根据端点生成 H2（TCP/443）与 H3（QUIC/443）节点，展示并支持复制 mihomo YAML。
- **完全独立**：不写入 `nodes:*` / `health:*` / `settings:*`，不参与节点列表、输出配置、测速或任何现有调度；删除页面即可移除。
- **风险提示**：页面内明确 Cloudflare 条款、AI 可用性不保证、客户端需较新 mihomo。

## v2.50.2 — 2026-11-25

节点列表排序、单节点测速与命名调整。

- **默认排序**：锁定置顶 → 可进配置 → 地区未启用 → 已抛弃；组内按核心延迟从低到高，未探测/超时排最后。
- **单节点测速**：每行新增 ⚡ 按钮，只测当前节点，不触发全量测速，也不打乱增量测速节奏。
- **命名**：统一为 `🇭🇰 HK-01`（国旗 + 国家码 + 固定序号）；序号按国家内稳定顺序，不随延迟变化，避免客户端把节点当新节点。

## v2.50.1 — 2026-11-25

修复全站页脚位置，无功能变更。

- 页脚 `SUB-Aggregation vX · MIT · by Bob Vane` 之前是 `.app-shell`（横向 flex）的子元素，被当成右侧 flex 项、占满剩余宽度。现移到 `.app-shell` 外、页面内容下方，居中显示。

## v2.50.0 — 2026-11-25

测速引擎改为 mihomo 核心，所有协议真实测速（含 UDP）。

- **核心测速**：移除 TCP/TLS 握手探测，统一由 mihomo 核心发起真实 HTTP 请求（`/proxies/:name/delay`）。Hysteria2 / TUIC / WireGuard / AnyTLS / SSR 等全部协议都参与健康状态、排序与慢节点判定。
- **多 URL fallback**：gstatic / cloudflare / apple 依次尝试；核心启动失败时本轮标记 unknown，不误杀节点。
- **增量测速**：订阅拉取后只测新增/变化节点；每 6 小时或手动「立即测速」做全量。
- **核心内置与升级**：Docker 构建从官方 `metacubex/mihomo:latest` 镜像 COPY 二进制（只走 Docker Hub）；设置页显示版本，支持从 GitHub 官方 Release 升级到 `/data/core/mihomo`（best-effort）。
- **阈值/评分**：新增 `core_drop_latency_ms`（500–10000，默认 3000）；评分延迟归一化改为 3000ms；TLS 维度不再参与评分。
- **UI**：节点列表移除「UDP · 不适用」，所有节点显示核心延迟；设置页新增「测速核心」区块（版本 / 检查更新 / 升级 / 立即测速 / 测试地址）。
- **许可证**：新增 `THIRD_PARTY_NOTICES.md`（mihomo GPL-3.0）。

## v2.48.2 — 2026-11-25

节点列表默认排序与国家组弹窗排版调整。

- **默认排序**：锁定节点仍置顶；其后依次为「可进配置」→「地区未启用 / 手动移出」→「已抛弃」。用户先看到会进入输出配置的节点，被排除的沉底，可看可不看。
- **国家组弹窗**：「显示全部已知国家」移到搜索框之前，文字在前、复选框在后；修复全局 `input { width: 100% }` 把复选框撑满的问题，复选框固定 16px，国家名占剩余宽度。

## v2.48.1 — 2026-11-25

版本发布约定更新，无功能变更。

- **每次改动都递增版本号**：默认只递增末位（`2.48.0` → `2.48.1` → … → `2.48.9`），末位到 **10 进一位**（`2.48.9` → `2.49.0`）。
- 同步更新 `CONTRIBUTING.md` 的递增规则与文档维护基线。

## v2.48.0 — 2026-11-25

节点列表新增「国家组」自由多选，未选国家默认不进入输出配置。

- **自由多选**：节点列表工具栏新增「国家组」按钮，弹窗列出全部已知国家（按当前节点数排序，支持搜索与「显示全部已知国家」），勾选即长期保存，不设固定预设。
- **长期保留**：选择写入服务端设置 `output_countries`，跨重启、跨订阅更新保留；勾选暂时没有节点的国家也会保留，后续出现时自动生效。
- **输出过滤**：`generate()` 在自动命名后按白名单过滤，mihomo / sing-box / base64 / 订阅链接统一生效。空选择 = 不过滤（保留全部）；启用过滤时未识别国家的节点默认排除；锁定节点始终强制进配置。
- **节点列表标识**：未选国家的节点显示独立灰色标签「地区未启用」，新增同名筛选与统计；与健康语义的「已抛弃」保持分离。
- **输出页统计**：`/api/output/status` 新增 `excluded.country`，「未进配置」原因显示「地区未启用 N」。
- **接口**：新增 `GET/PUT /api/nodes/countries`；`GET /api/nodes` 每行新增 `countryExcluded` 字段。
- **测试**：新增服务层与 API 回归；同时把两个会真实发起 IP 地理查询的配置生成测试改为预置缓存，消除 CI 外网依赖导致的 20s 超时。

## v2.47.2 — 2026-11-12

节点列表由翻页改为固定视窗滚动，无接口与数据变更。

- **去掉分页**：原来每页 10 条 + 底部翻页条（上一页/页码/下一页），节点一多就要反复翻页、还会打断对比。改为一次性渲染全部筛选结果，表格视窗固定显示 **12 个节点**的高度。
- **滚轮滚动**：视窗高度 = 表头 + 12 行（1440×950 下实测 45.55 + 12 × 83 = 1041.5px），原生 `overflow-y` 滚动，滚到底自然传递给页面。
- **右侧指示块可拖动**：隐藏原生滚动条，换成自绘胶囊指示块（常显淡色，移入表格或拖动时加深）。支持拖动、点击轨道跳转，指示块长度随内容比例变化（最短 28px），并同步 `aria-valuenow`。
- **高度稳定**：行高与表头高在渲染后实测写入 CSS 变量（取无副标题的行作基准，避免「已锁定 / 已移出配置」把基准撑高），字体加载完成后再校准一次，筛选切换时视窗高度不跳动。
- **空态收敛**：筛选无结果时视窗收缩为表头高度，指示块隐藏，不再留一大片空白。
- 筛选 / 搜索 / 排序后自动回到列表顶部（原来靠重置页码，改为 `scrollTop = 0`）。

## v2.47.1 — 2026-11-12

登录页左栏垂直间距微调，无功能与接口变更。

- **品牌名与标语贴紧**：`SUB·Aggregation` 与「自托管 · 数据只在你自己的机器上」之间由 46px 收到 **16px**。
- **标语与大标题拉开**：胶囊标签到大标题由 20px 加到 **36px**，与上一段形成一紧一松的节奏。
- 根因不在数值本身：样板左栏是**三块**（品牌 / 中间文案 / 底部三特性）用 `justify-between` 分担空隙，我们只有两块，会把全部余量（152px）堆在品牌下面。改为 `flex-start` + 固定间距后，左栏内边距同时对齐到样板的 48px（原为 40/44）。

## v2.47.0 — 2026-11-12

界面按设计稿全量重做（Aurora Glass 风格），底层架构与接口不变。

- **六个业务页 + 登录页 + 外壳全部重写**：订阅管理、节点列表、分流规则、输出配置、设置按设计稿的结构、排版、颜色、按钮与表单逐一对齐；侧栏导航、顶栏面包屑/搜索/运行状态/主题切换同步重做。
- **视觉体系**：极光背景光斑漂移、玻璃拟态（`blur(20px) saturate(140%)`）、品牌渐变，双主题令牌统一挂在 `[data-theme]`；**默认浅色主题**，深色可切换。
- **字体自托管**：Inter 100–900 与 JetBrains Mono 100–800 以 base64 woff2 内联进页面（约 116 KB），不再依赖 Google Fonts 等外部 CDN，离线/内网部署字形一致。
- **设置页按「常规 / 网络代理 / 账号安全」三段重排**：滑杆（订阅更新间隔、慢节点阈值）带渐变进度、5 个出网目标的三态分段控件、绕过列表 chip、密码强度四段条与两次输入校验。保存仍然只提交用户实际改动的字段，「回显算出的生效值再整体写回」的老问题不再出现。
- **分流规则页**：快速预设条、13 类规则组（编号/图标/命中计数/整组开关）、组内锁死 chip、右侧规则库（类型分段 + 搜索 + 加入规则弹窗 + 立即刷新）。默认展开「AI 平台」「国外媒体」两组，与设计稿初始态一致。
- **回归中修掉的问题**：
  - 侧栏 6 个导航项丢失点击处理（点侧栏无法切页）——重写外壳时漏了 `onclick`。
  - 规则库搜索的清除按钮在输入为空时仍然显示（`display:grid` 覆盖了 `[hidden]`）。
  - 规则库条目第二行说明恒为空（接口只返回 `id/type/mrsUrl`），补齐为「聚合/站点分类 · MetaCubeX」。
  - 登录失败提示中英混杂（`密码错误: Invalid password`）改为「用户名或密码错误」。
  - 页头标题/副标题、组名、规则库标题、chip、目录行等字号行高逐项按设计稿校准（如页头 36px/40px、组名 16px、规则库标题 16px、搜索框 42px、chip 30px）。
  - 弹窗按设计稿统一：默认宽 512px（加入规则 448、扫码 384、配置预览 768、健康历史 672）、关闭按钮由文本「✕」换成 18px 线性图标（32×32 热区）、头部内边距 16/24、正文 24、弹窗内输入框 42px、主按钮整宽并带图标（「添加」加号／「保存」无图标）。
  - 首屏侧栏计数徽章显示 0（节点列表 0／订阅管理无徽章），与仪表盘「节点总数 22」自相矛盾：列表未加载时改用仪表盘汇总兜底，进入页面后仍以实际列表为准。
  - 订阅行「更新」按钮在拉取中被 `⏳ 更新中` / `🔄 更新` 覆盖成 emoji，线性图标会丢失；改为图标 + `spin` 旋转 + 文字，拉取结束恢复成与初始渲染一致的图标按钮。「保存中」「拉取节点」也去掉了 emoji。
  - 三项 UI 静态断言同步到新结构（版本占位符、节点表头/复制按钮、代理目标分段控件的回环测试桩），断言意图不变。
- 未改动：解析、健康探测、GeoIP、配置生成、存储与全部 API 行为。

## v2.46.2 — 2026-11-12

依赖安全更新，无功能变更。

- `@hono/node-server` 2.1.3 → **2.1.6**：修复请求路径中的反斜杠被当作路径分隔符、可能绕过基于路径的访问控制的问题。本项目未使用 `serveStatic`，属预防性升级，但服务端组件不应停留在已知有问题的版本上。
- `yaml` 2.9.0 → **2.9.1**（补丁版本）。
- 开发依赖（不进运行镜像，只影响本地与 CI）：`@typescript-eslint/eslint-plugin` / `parser` 8.67.0 → **8.72.1**、`vitest` 与 `@vitest/coverage-v8` 5.0.0 → **5.1.0**、`prettier` 3.9.6 → **3.9.10**。
- `.github/dependabot.yml` 增加 Docker 生态的 `node` **主版本忽略规则**：Dependabot 曾提议把基础镜像从 `node:24-alpine` 提到 `node:25-alpine`，但 Node 25 是奇数号临时版本，只维护到 2026 年 6 月，已停止安全更新；基础镜像的主版本必须由人判断，不接受自动 PR。次版本与补丁仍会自动提议。

## v2.46.1 — 2026-11-12

依赖安全升级与仓库整理，无功能变更。

- 生产依赖升级：`hono` 4.13.8 → **4.13.18**、`@hono/node-server` 2.1.1 → **2.1.3**，修复 `serveStatic` 路径二次解码问题（本项目未使用该 API，属预防性升级）。
- 构建依赖升级：`vite` 7.3.6 → **7.3.8**；通过 `overrides` 强制 `source-map-js` 到 **1.2.2**。
- 升级后 `npm audit --omit=dev` 为 **0 vulnerabilities**；剩余的 `npm audit` 告警全部落在构建期 `devDependencies`（`@vitest/mocker`、`minimatch` / `brace-expansion` 链条），不进运行镜像，运行容器内只有单个 `dist/server.mjs`。
- 仓库整理：删除 19 个历史分支（`release/v2.38.4`~`v2.38.9`、`chore/*`、`fix/*`、`feat/*` 及 4 个 Dependabot 分支），关闭对应的自动化 Pull Request，工作流统一为「本地开发 → 推送 main → 打 tag 发版 → NAS 拉取镜像」。
- 新增 `.github/dependabot.yml`：依赖更新改为每月一次、按生产/开发分组，减少重复 PR 噪音。

## v2.46.0 — 2026-11-12

出网代理模型重写为「5 个目标 × 3 态」，目标是零配置无感可用。

- 代理策略从「用途勾选 + 模式」改为 **5 个目标 × 3 态**：目标为订阅拉取、规则目录同步、版本检查、域名解析、IP 归属；每项可单独设为「自动 / 代理 / 直连」。
- 「自动」的语义统一为 **先直连、不通再走代理**：直连探测只等 3 秒（`PROXY_PROBE_TIMEOUT_MS`，只约束握手 + 收到响应头，拿到响应头就按完整业务超时下载 body）；两路都失败时错误信息合并展示「直连失败：X；代理也失败：Y」。
- 代理地址即总开关：**填了才走代理，留空 = 全部直连**。全新部署无需任何配置就能用，网络通顺的 VPS 不必进设置页。
- bypass 优先级最高、一票否决：命中绕过列表的地址始终直连，即使该目标选了「代理」。理由是不走代理本就更快，且内网地址走代理多半不通。
- 不做负缓存：订阅 24h、目录同步每月、DoH 6h、IP 归属 30 天，出网间隔极长，缓存「哪个目标失败」没有收益，且会让用户改完设置后仍看到旧结论。
- 设置页「网络代理」重做为三段：① 代理地址（协议 + IP + 端口，端口预设 7893/7890/7891，「测试代理」按钮在地址右侧，带账号密码或域名代理时可切「高级」直接编辑完整地址）② 使用代理节点（5 行三态单选 + 每个目标的代价提示）③ 绕过代理地址（输入框 + 7 个可点击标签，点击加入或移除，也可手工输入）。
- 保存只提交用户真正改动过的字段；脱敏后的地址（`user:***@`）不会再被回存成真实配置；地址格式在前端先校验一次。
- 「测试代理」固定走代理，不受目标策略和 bypass 影响，只回答「这个代理地址本身通不通」。
- 移除单条订阅的 `useProxy` 覆盖：订阅抓取策略统一由设置页「订阅拉取」控制，订阅表单里的代理下拉框与列表中的代理徽标一并删除，改为一行说明。
- 存储键收敛为 `proxy_url` / `proxy_targets` / `proxy_bypass`；旧的 `proxy_mode`、`proxy_scope`、`proxy_fallback` 在启动时一次性迁移（`github` 拆为规则目录同步 + 版本检查，`geo` 拆为域名解析 + IP 归属，`mode=off` 迁移为 5 项全直连），迁移后不再读写。
- `GET /api/settings` 不再返回 `proxy_raw` / `proxy_effective`，改为 `proxy_url`（脱敏）+ `proxy_targets`（补全默认）+ `proxy_bypass` + `proxy_meta`（目标清单、预设标签、内置默认、探测时限由后端下发，避免前后端各写一份）。
- 未改变的部分：节点测活与测速始终裸 TCP/TLS 直连，不经过任何代理。
- 顺带清理：删除订阅代理覆盖相关的前后端代码与测试、设置页失效的函数与 DOM、`ip-geo.service.ts` 中零调用的单 IP 查询备用实现（`batchQuery` 设计上明确不降级单查，真正的备用链路是 DoH 双端点）。
- 本次为代理体系的成体系重构，未引入不兼容的存储格式（旧配置自动迁移），按 MINOR 递增。

## v2.44.3 — 2026-11-11

- 代理配置收敛为单一入口：移除「跟随环境变量」模式，设置页只保留「直连 / 手动指定代理地址」；运行时不再读取 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`。
- `.env.example` 与 `docker-compose.yml` 删除三项代理变量，代理地址只在面板「设置 → 网络代理」配置，避免两处配置产生歧义。
- 升级迁移：首次启动若检测到旧 `proxy_mode=env`，或从未保存模式但存在可用的环境变量代理，自动导入为 `manual` + 代理地址并打印日志；旧 env 模式无可用地址时回退直连。
- `NO_PROXY` 与内置 bypass 列表完全重复，已随环境变量代理一起移除；设置页 bypass 仍会与内置列表合并。
- `GET /api/settings` 移除 `proxy_env_detected` 与 `proxy_effective.env_detected` 字段，设置页同步删除环境变量提示。
- 未改变既有策略：节点测活/测速始终直连；订阅抓取默认直连；仅「代理失败 → 回退直连」，直连失败不回退代理。

## v2.44.2 — 2026-11-10

- 网络代理用途收敛：默认只让 GitHub 规则库同步与地理查询走代理，订阅抓取默认强制直连（无需代理，手机/直连环境可直接拉取），消除「Fetch timeout」误判。
- 订阅抓取超时由 10 秒放宽到 30 秒：境外大订阅不再轻易超时失败；修复 `fetcher.ts` 超时常量命名错误（`SUBSCRIPTION_SUBSCRIPTION_FETCH_TIMEOUT_MS` 误写，导致实际超时逻辑引用未定义符号）并统一两处常量。
- 回退策略修正：直连失败的用途不再回退到代理（只有代理失败才回退直连），避免「我只想给 GitHub 走代理」却让订阅因代理不可达而失败；`subscription` 用途默认直连且 `useProxy='off'` 可强制裸连。
- 设置页「网络代理」持久化修复：GET 拆分「原始存储值 / 生效值 / 环境变量检测」，表单只回显原始值；保存只提交用户实际改动过的字段（脏字段），杜绝 env 带密码保存 400、scope/bypass/mode 被固化、直连模式清空已存地址等问题。
- 新增环境代理按用途收窄能力：env 模式不再强制作用于全部用途，用户在设置页可单独勾选 GitHub / 地理 /（可选）订阅抓取。
- 侧栏与登录页左下角版本号改为读取 `/api/meta`（单一来源 `package.json`），并加 `Cache-Control: no-store`，升级镜像后浏览器不再渲染旧版本号。
- 新增订阅超时常量一致性、代理回退策略、设置页 GET→PUT 回环、版本号展示等回归测试。
- 本次为代理策略与设置持久化的常规修复，未引入不兼容变更，按 PATCH 递增。

## v2.44.1 — 2026-11-10

- 分流规则：社交组新增 `geosite:TWITTER` / `geosite:META`，加密货币组新增 `geosite:BINANCE` / `geosite:OKX`，均为组内点名固定规则（不可单独取消）、原生 `GEOSITE` 输出，排在各自聚合分类之前。
- `geosite:META` 归入社交策略组：Muse AI（`muse.ai`）已由 AI 平台组原有的 `category-ai-!cn` / `category-ai-chat-!cn` 聚合规则收录，且这两条规则排在 `GEOSITE,meta,社交` 之前，因此 Muse AI 仍走 AI 平台策略组；上游不存在独立的 `MUSE` 分类，故不新增 `geosite:MUSE`。
- 节点列表：移除第一列的锁定图标开关，改为操作列的「锁定 / 解锁」文字按钮（语义不变 —— 无视测活与延迟、强制进配置）。
- 节点列表新增「移出配置 / 恢复」按钮，手工选定节点不进入输出配置；新增单节点接口 `POST /api/nodes/excluded`、`GET /api/nodes` 的 `excluded` 字段，状态列显示「已移出」。
- 锁定与移出配置互斥：移出配置时自动解锁，锁定已排除节点时自动恢复，避免 `getNodes()` 的 `locked > disabled` 优先级让操作看起来无效；前端乐观更新并在保存失败时完整回滚。
- 节点自动命名的二字码改为中文国家名（`🇨🇦 CA VLESS-09` → `🇨🇦 加拿大VLESS-09`）；`metadata.country` 仍保留二字码，Mihomo 地区分组走纯 IP 定位，不受影响。
- 同步修正节点列表说明文案、命名格式说明与文档维护基线；新增节点排除接口与前端操作列的回归测试。
- 本次为规则与界面层的常规小更新，未引入不兼容变更，按 PATCH 递增。

## v2.44.0 — 2026-11-09

- 出网代理改为「按用途可选」：新增订阅抓取 / GitHub 升级与规则目录 / 地理查询三类用途，支持直连（默认）、环境变量、手动地址三种模式。
- 设置页新增「网络代理」卡片：代理模式、地址（密码脱敏）、用途勾选、绕过列表、失败回退和连通性测试；设置保存在项目设置（`app.db`）中。
- 单条订阅新增 `useProxy`（自动 / 强制代理 / 强制直连），可覆盖全局策略；自动模式支持代理失败回退直连、直连失败回退代理，超时不回退。
- 订阅抓取、升级检测、规则目录同步、DoH 解析与 ip-api 查询统一走 `src/engine/http-client.ts`；升级检测和目录同步补充 5 秒 / 15 秒超时。
- 网络错误改为递归展开完整 `cause` 链，代理 407 等深层原因不再只显示「Request was cancelled.」。
- 节点测活/测速保持裸 TCP/TLS 直连，新增隔离测试防止误接入 HTTP 代理。
- 移除 `docker-compose.yml` 中硬编码的个人代理默认值 `192.168.2.5:7890` 与 `NODE_USE_ENV_PROXY` 运行前提；不配置代理也能正常直连运行。
- 修复 `npm run build:server` 在 Windows 下因 banner 引号导致 esbuild 多输入文件报错的问题，改用跨平台 `scripts/build-server.js`。

## v2.43.1 — 2026-11-04

- 修复 VLESS-XHTTP 节点在 Mihomo / Clash Meta / OpenClash / Stash 中测速超时：生成器不再把 `encryption` 硬编码为 `none`，改为原样透传链接中的 VLESS Encryption（`mlkem768x25519plus.native.0rtt.<key>`，Xray v25+ / 3X-UI 加密入站必需）。
- 修复 XHTTP 传输丢弃 `flow=xtls-rprx-vision` 的问题：3X-UI 把 TCP 入站克隆为 XHTTP 时服务端会校验该字段，缺省会握手后被断开；现在 XHTTP 原样保留 `flow`，WS/gRPC 仍不输出。
- 从结构化模型回写 VLESS 链接时同样保留 VLESS Encryption，不再退化为 `encryption=none`。
- 新增 ML-KEM 透传、XHTTP `flow` 保留、WS 不输出 `flow`、加密链接回写的回归测试。
- 真机验证：`US VLESS-02` / `MY VLESS-02` 在 Mihomo v1.19.33 下测速分别约 671ms / 497ms，同机 TCP 节点亦正常。

## v2.43.0 — 2026-11-02

- 修复节点列表「锁定」点击后刷新失效：移除已删除的 `refreshNodeCount()` 调用，锁定状态现在会正常保存并在刷新后保留。
- 恢复 Mihomo / Clash Meta / OpenClash / Stash 的 VLESS-XHTTP 输出：`network: xhttp`、`xhttp-opts.path/host/mode`，并保留 REALITY、ECH、x-padding 与缺省 `alpn: [h2]`。
- 修复同一服务器、同一端口、同协议的 TCP 与 XHTTP 节点被误去重的问题：节点指纹对 XHTTP 追加 `:xhttp`，去重、锁定/禁用与健康数据统一使用同一指纹。
- XTLS `flow` 仅对 TCP 传输输出，避免 WS/XHTTP/gRPC 携带互斥的 Vision 参数。
- 修复发布门禁脚本的 shebang 导致 `tests/tools/release-audit.test.ts` 在 Vite SSR 下报 `SyntaxError` 的问题，全量测试恢复通过。

## v2.42.0 — 2026-11-02

- 按 sing-box 1.14/1.15 官方 schema 重写输出映射，修复配置无法加载的问题：
  DNS server 改用 `type: https/local` 新格式；tcp 节点不再输出无效 transport；gRPC 使用 `service_name`；h2 映射为 `http`。
- 修正协议字段：VMess `method → security`、Shadowsocks `ss → shadowsocks`、Hysteria2 `server_ports/up_mbps/down_mbps/tls`、TUIC 的 TLS 与 `zero_rtt_handshake`、AnyTLS 的 `tls` 与时长字符串。
- WireGuard 改输出顶层 `endpoints` + `peers`（sing-box 1.13 起已移除 wireguard outbound）；无法表达的 SSR、XHTTP、TUIC V4 节点会自动跳过，不再产生悬空引用。
- Base64 四格式补全 YAML 源重建字段：VLESS 的 `fp/spx/alpn/allowInsecure`、VMess 的 `sni/fp/alpn/allowInsecure`、Trojan 的 ws/gRPC 传输层与 TLS 参数；VMess 链接解析同步保留这些字段。
- 节点重名处理修复：`[X, X, X-1]` 不再生成两个 `X-1`，所有输出格式的名称保持唯一。
- 输出页二维码改为本地生成，订阅 token 不再发送给第三方服务；Base64 格式预览先解码再展示；下载失败时提示真实原因；Sing-box 从“纯链接”分组移入“完整配置”分组。
- 删除未使用且语法不符合 Shadowrocket/Surge 的 `shadowrocket.ts` 生成器及其测试。
- 新增 sing-box 官方 schema 字段一致性测试，覆盖全部支持的协议与 DNS / endpoint。

## v2.41.0 — 2026-10-28

- REALITY 节点输出 `reality-opts.support-x25519mlkem768: true`（链接显式 false/0 时尊重原值），修复 Xray 26.9.8+ 服务端因缺少 X25519MLKEM768 而认证失败的问题。
- 不再把 Xray 的 `spx` 写入 Mihomo `reality-opts`（Mihomo 不支持该字段），原始值仍保留在节点元数据中供链接回写。
- Clash/Mihomo YAML 订阅支持 `servername` 作为 SNI，并保留 `reality-opts` 中的 `spx` 与 `support-x25519mlkem768`。
- 自动命名改为每个国家码独立从 01 编号，节点增删不再导致其他国家节点整体重命名；锁定节点在本国组内优先拿小号。
- 编辑订阅修改链接并保存后自动拉取最新节点，不再需要手动再点「更新」。
- 新增 REALITY 字段映射、Clash YAML SNI、混合链接端到端输出与命名稳定性回归测试。

## v2.40.1 — 2026-10-28

- 订阅更新失败时展示真实失败原因，包括 DNS 解析、连接失败等底层网络错误，并恢复最近失败时间、重试次数和下次重试信息。
- 订阅管理新增「编辑」按钮，可修改订阅名称和链接；修改链接后会重置旧失败/重试状态，并提示点击「更新」重新拉取节点。
- 修复新增订阅后仍被「更新失败」等筛选条件隐藏、看起来像添加失败的问题。

## v2.40.0 — 2026-10-21

- 仪表盘增加订阅失败、不通节点和已抛弃节点的快捷入口，可直接跳到对应筛选结果。
- 订阅和节点列表增加搜索、状态/协议筛选、排序与结果计数，并在本机浏览器记住上次选择。
- 订阅失败状态更明确，展示重试暂停/下次重试信息，并提供立即重试入口。
- 统一成功与失败提示；长任务继续显示进度，失败信息提供下一步建议。
- 窄屏侧栏可折叠，订阅和节点宽表格可横向滚动。
- 提高正文、状态文字和表格字号及对比度，补充键盘焦点提示。

## v2.39.4 — 2026-10-21

- 每次打开或刷新页面时重新检查 GitHub 最新 Release；移除 6 小时成功缓存，并禁用浏览器及代理缓存。
- 检查失败时继续明确显示“暂时无法检查”，不误报为已是最新。

## v2.39.3 — 2026-10-21

- 订阅自动更新失败后安排 1、2、4 小时的有限重试；重试只请求失败的订阅，不重置常规更新间隔。
- 订阅列表显示最近失败原因、失败时间和下次重试时间；重试耗尽后提示可手动更新。
- 成功更新会清除失败信息与重试状态。

## v2.39.2 — 2026-10-21

- SQLite 前缀列表改用主键范围查询，避免 `substr()` 导致全索引扫描，并保持下划线、百分号和 Unicode 前缀的精确匹配。
- 健康历史记录写入 30 天过期时间；订阅更新成功后清除升级前遗留的过期历史，包括孤儿历史。
- DNS 缓存设置 6 小时过期，IP 归属缓存设置 30 天过期，避免 SQLite 键持续累积。

## v2.39.1 — 2026-10-19

- 按已选 Atlas 方案统一全站米白与森林绿配色、衬线标题、侧栏、顶部导航和开放式布局。
- 保留原有业务功能、交互、接口和数据逻辑；新增 Atlas 页面头部与面包屑。

## v2.39.0 — 2026-10-19

- 侧栏版本号增加 GitHub Releases 更新提示：发现新版本时显示红点，悬停可查看线上版本号，点击版本号打开对应 Release。
- 精简并重组项目文档，按架构、API、生成、规则、节点健康、部署、安全和维护分主题查阅。
- 统一应用、锁文件和文档维护基线版本。

历史版本的详细变更见 [GitHub Releases](https://github.com/bobvane/SUB-Aggregation/releases)。
