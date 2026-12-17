# 节点探测与地理归属

## 探测能力边界

`src/services/core-probe.service.ts` 用 mihomo 核心做真实端到端测速（`GET /proxies/<name>/delay`）。一个节点的多个测试 URL **并行**发出、首个成功即返回（v2.54.0；此前串行 fallback，死节点要等 URL 数×5 秒）；并发节点数 32，每 100 个节点一个 mihomo 实例、批次串行（v2.54.0 起单轮全量 463 节点约 1 分钟）。

`GET /api/nodes/probe/status` 轮询的后台任务由 `node-probe.service.ts` 的 `startProbeJob/getProbeJob` 提供；所有探测（自动增量/全量、手动任务、单节点）共用一条严格串行队列，同一时刻只有一轮在写健康历史。结果**不是客户端端到端延迟**，客户端 Mihomo `url-test` 才负责实际代理选择。

核心启动失败/单批失败的节点结果是 `unknown`：不写健康数据，也不写入 `probe:tested_hashes`（v2.54.0），下一轮增量测速会重新选中它们。

健康历史写入 `health:hist:{fingerprint}:{timestamp}`（按指纹精确读取，`...:vless` 不会误读 `...:vless:xhttp`）、`health:latest:{fingerprint}`。探测版本键用于识别探测器、评分公式和数据结构版本；升级时不要随意删除健康历史，否则会改变节点筛选结果。

增量测速：非全量轮次只测新增/变化节点；每 6 小时一轮全量。已退出节点池的指纹，其历史在自动更新清理时只保留 24 小时（v2.54.0）；有效节点保留 30 天。

节点筛选优先级以 `src/services/config.service.ts` 为准：锁定节点绕过自动健康/移除筛选；其他节点按用户禁用状态、健康状态和下线状态决定是否输出。任何变更都要检查所有配置格式的一致性。

## GeoIP

`src/services/ip-geo.service.ts` 先解析域名节点的 IPv4，再批量查询国家归属并缓存。域名解析失败会写 1 小时负缓存（v2.54.0），避免每分钟的 GeoRetry 对已消失的域名反复发 DoH。

v2.54.0 起，请求路径（`/api/nodes`、配置生成、输出状态页）只读地理缓存（resolver `offline` 模式），**不发起任何外网查询**；外网查询统一由 `prewarmIpGeo`（订阅更新、手动「重新检测国家码」、每分钟定时重试）完成。resolver 对域名节点先走 DoH 拿到 IP 再查 ip-api，不会把域名直接发给 ip-api。

Node 内置 `fetch` 访问 DoH 或 GeoIP 服务需按网络环境配置代理。代理设置详见 [`DEPLOYMENT.md`](./DEPLOYMENT.md)。
