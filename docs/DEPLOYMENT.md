# Docker 与 NAS 部署

## 运行要求

- Docker Engine 与 Docker Compose；镜像基于 Node.js 24。
- 持久化挂载 `/data`，SQLite 默认文件为 `/data/app.db`。
- 首次启动必须设置 `ADMIN_PASSWORD`。出网代理为可选项：在面板「设置 → 网络代理」配置；不配置代理时全部直连。

仓库根目录的 `docker-compose.yml` 是部署模板。将 `image:` 改为实际镜像地址，创建 `.env`：

```dotenv
ADMIN_PASSWORD=替换为强密码
GITHUB_TOKEN=
```

### 代理设置与用途

设置页「网络代理」分三段：① 代理地址（协议 + IP + 端口，留空即不使用代理）② 使用代理节点 ③ 绕过代理地址。

**不填地址 = 全部直连**，零配置即可运行，网络通顺的 VPS 不需要任何设置。填了地址后，五项目标各自可选三态：

| 策略 | 行为 |
|---|---|
| 自动 `auto`（默认） | 先直连，3 秒内拿不到响应头再改走代理；两路都失败时报错 |
| 代理 `on` | 直接走代理 |
| 直连 `off` | 只走直连 |

五项目标是：订阅拉取、规则目录同步、版本检查、域名解析（DoH）、IP 归属（ip-api）。默认全部「自动」，因此填上地址后 GitHub 规则库与地理查询在国内会自动落到代理，而订阅在直连可用时仍走直连（保留 30 秒业务超时）。命中绕过列表的地址始终直连，不受目标策略影响。

代理密码保存在 `app.db` 的 settings 表中，界面以 `***` 脱敏显示；备份数据库即包含该密码，请妥善保管备份文件。

**节点测活与测速始终直连**（裸 TCP/TLS），不经过上述代理。

启动和升级：

```bash
docker compose pull
docker compose up -d
docker compose ps
docker compose logs --tail=100 sub-aggregation
```

端口默认 `20130`。如需改宿主机端口，可调整映射左侧端口；容器端口保持 `20130`。

## 备份与恢复

升级前停止或暂停写入，然后备份宿主机挂载目录（至少包含 `app.db`）。恢复时将数据库放回相同挂载位置，再启动容器。不要把运行数据库放在临时容器文件系统中。

## 本地开发

```bash
npm ci
npm run build:server
npm start
```

开发期间可用 `npm run dev`。修改前端源码后执行 `npm run build:html`。应用需要 Node `>=22.21`；生产镜像使用 Node 24。

## 发布

GitHub Actions 工作流位于 `.github/workflows/`。镜像版本取自 `package.json`，并应与 `src/meta.ts`、`package-lock.json` 一致。发布前备份生产数据，先拉取目标镜像并检查容器健康状态，再确认订阅与配置输出正常。

不要把 NAS 地址、代理地址、真实订阅 URL、密码或 token 提交到仓库；个人部署值留在未跟踪的 `.env` 中。


## 运行日志（v2.55.3）

- 日志文件默认写在数据库同目录：容器内 `/data/app.log`（NAS 部署对应 `./data/app.log`，通常为 `/vol1/1000/Docker/SUB-Aggregation/data/app.log`）；可用环境变量 `LOG_FILE` 指定其他路径。
- 超过 5MB 自动轮转为 `app.log.1`（只保留一份旧日志，再次轮转覆盖旧备份），总占用约 10MB。
- 记录订阅拉取/更新、连通性测速、吞吐筛选（含每个节点 4MB/10MB 结果）、输出配置生成、服务启动/退出与定时任务；URL/token/password/uuid/secret 会脱敏。


## 实例间测试结果同步（v2.55.4）

- 设置 → 吞吐测试 → 「推送 VPS（测试结果同步）」：
  - 接收方：填写配对哈希并保存即可接收（无需填地址）。
  - 推送方：填写 VPS 域名/IP（如 `vps.example.com`，无端口默认 HTTPS 443；也可 `vps.example.com:8443` / `http://1.2.3.4:20130`）+ 同一个配对哈希，保存后**吞吐测试完成**自动推送（节点列表立即测速不推送），也可「立即推送」。
- 接收接口：`POST https://<vps>/api/sync/ingest`，请求头 `X-Sync-Token: <配对哈希>`；VPS 反向代理需把该路径转发到项目容器；未配置哈希时接口返回 403。
- 同步只传节点 fingerprint、连接参数哈希、健康/吞吐测试结果（不传订阅链接/密码/uuid）；按节点连接参数哈希校验，只接受时间戳更新的结果。
- 只有推送方（家庭 NAS）需要执行吞吐筛选；VPS 不需要执行，也不应点击吞吐筛选（页面已有红色流量警示）。
