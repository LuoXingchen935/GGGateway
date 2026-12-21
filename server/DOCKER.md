# GGGateway 云端版 Docker 部署说明

云端版（`server/` 目录，Node 22 + TypeScript）以单个容器运行：网关 HTTP 服务 + 内置无头 Chromium（承载 WAA 签名解释器）。

## 镜像

| 项 | 值 |
| --- | --- |
| 仓库地址 | `registry.sccd.szl724.com/ggchan/gggateway` |
| 标签 | `latest`（每次发布更新）、`YYYYMMDD-HHMMSS`（发布时间戳，可用于回滚） |
| 构建方式 | 仓库 GitHub Action `.github/workflows/docker-publish.yml` 手动触发（workflow_dispatch），自动构建并推送，**无需本地构建** |
| 基础镜像 | `node:22-bookworm-slim` + `npx playwright install --with-deps chromium` |

镜像内置 Chromium（`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`），WAA 签名依赖它，**不要替换成 alpine 或其他精简镜像**。镜像体积比纯 Node 镜像大几百 MB。

## 端口

| 容器端口 | 说明 |
| --- | --- |
| `18080` | 网关 HTTP 服务（API、`/admin` 管理面板、`/healthz` 健康检查） |

宿主机端口可自由映射，例如 `-p 18080:18080` 或 `-p 8080:18080`。

## 卷映射

| 容器路径 | 内容 | 说明 |
| --- | --- | --- |
| `/data` | `state.json`（账号与配置）、`logs/`（运行日志）、`invocations/`（调用记录）、`captures/`（原始流量）、`quota.json`（配额）、`waa-interpreters/`（WAA 解释器缓存）、可选 `playground-site-key.txt` | 唯一需要持久化的目录，**升级镜像时不要删除** |

两种挂载方式：

- 命名卷（推荐）：`-v gateway-data:/data`
- 绑定宿主目录：`-v /srv/gggateway:/data`。容器以 `node` 用户（UID 1000）运行，宿主目录需可写：`chown -R 1000:1000 /srv/gggateway`

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | 镜像内置值 | 容器内监听地址；镜像与 compose 已内置默认值，一般不必覆盖 |
| `PORT` | `18080` | 容器内监听端口 |
| `DATA_DIR` | `/data` | 数据目录 |
| `PLAYGROUND_SITE_KEY_FILE` | `/app/assets/playground-site-key.txt` | 兜底站点密钥文件（镜像内已内置） |
| `PLAYGROUND_SITE_KEY` | 空 | 直接用环境变量提供兜底站点密钥 |
| `GATEWAY_API_KEY` | 空 | 固定网关 API Key；未设置时首次启动自动生成并打印在启动日志 |
| `ADMIN_TOKEN` | 空 | 管理面板令牌；未设置时用网关 API Key 登录 `/admin` |
| `GATEWAY_USER_AGENT` | 内置 Android Chrome UA | 出站请求与 WAA 页面共用的 User-Agent |
| `HTTPS_PROXY` / `HTTP_PROXY` | 空 | 出口 IP 所在地区不受支持时的出站代理（网关请求生效；WAA 页面请求全部本地拦截，不走代理） |
| `WAA_MAX_VMS` | `6` | 同时保留的签名 VM 上限，每个 VM 占用一个浏览器页面；内存紧张时调小 |

## 部署

### 方式一：docker run（使用仓库镜像）

```bash
docker pull registry.sccd.szl724.com/ggchan/gggateway:latest

docker run -d \
  --name gggateway \
  --restart unless-stopped \
  -p 18080:18080 \
  -v gateway-data:/data \
  -e WAA_MAX_VMS=2 \
  registry.sccd.szl724.com/ggchan/gggateway:latest
```

启动后查看日志获取自动生成的 API Key：

```bash
docker logs gggateway
```

### 方式二：docker compose

`server/docker-compose.yml` 默认是**本地构建**（`build.context: ..`、`dockerfile: server/Dockerfile`），镜像名 `gggateway-cloud:latest`，端口 `${PORT:-18080}:18080`，卷 `gateway-data:/data`，健康检查 `http://127.0.0.1:18080/healthz`。

```bash
cd server
docker compose up -d          # 本地构建并启动
docker compose logs -f
```

要改用仓库镜像：删除 compose 中的 `build:` 段，并把 `image:` 改为 `registry.sccd.szl724.com/ggchan/gggateway:latest`。

### 方式三：本地构建镜像（可选）

构建上下文必须是仓库根目录：

```bash
docker build -f server/Dockerfile -t gggateway-cloud:latest .
```

## 升级与回滚

```bash
# 升级到最新
docker pull registry.sccd.szl724.com/ggchan/gggateway:latest
docker rm -f gggateway
# 用上文 docker run 命令重新创建容器（/data 卷保留，数据不丢）

# 回滚到指定时间戳标签
docker pull registry.sccd.szl724.com/ggchan/gggateway:20251221-133000
```

compose 方式：`docker compose pull && docker compose up -d`。

## 备份与恢复

```bash
# 备份 /data
docker run --rm -v gateway-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/gggateway-data.tar.gz -C /data .

# 恢复 /data
docker run --rm -v gateway-data:/data -v "$PWD":/backup alpine \
  sh -c "tar xzf /backup/gggateway-data.tar.gz -C /data"
```

## 运维

```bash
docker logs -f gggateway          # 实时日志
docker stats gggateway            # 内存与 CPU 占用
docker restart gggateway          # 重启
docker rm -f gggateway            # 停止并删除容器（不动数据卷）
docker volume rm gateway-data     # 危险：连同账号、日志一起删除
```

## 资源占用

WAA 签名由无头 Chromium 承载，实测（单浏览器实例）：

| 项 | 内存 |
| --- | --- |
| 浏览器固定开销（主进程 + GPU + 工具进程） | 约 190 MB |
| 每个签名 VM（一个页面） | 约 60–65 MB |
| 默认 `WAA_MAX_VMS=6` 满载 | 约 570 MB |

已做的控制：全局只保留一个浏览器实例、每个账号只占一个页面、没有页面时自动关闭浏览器、启动参数 `--disable-dev-shm-usage`（容器 `/dev/shm` 很小）。

建议主机可用内存不低于 1 GB；内存紧张时把 `WAA_MAX_VMS` 调到 `1`–`2`（代价是更多账号会反复重建签名环境，单次签名略慢）。

## 排错

签名失败时，`Session` 日志会写入一行 `WAA 诊断：…`，各段含义：

| 片段 | 含义 |
| --- | --- |
| `[init/page]` | 页面未捕获异常或未处理拒绝 |
| `[init/console]` | 页面 `console.error` 输出 |
| `[init/missing]` | 解释器可能用到、但当前页面缺失的浏览器能力（正常应为空） |
| `[init/env]` | 解释器看到的 `navigator.userAgent` |
| `[init/host]` | 浏览器或页面启动失败（含 Chromium 缺失） |

常见问题：

- `502 初始化回调超时（15 秒）`：解释器未回调。确认镜像未被精简、Chromium 可用，并检查容器内存是否不足。
- `[init/host]` 报浏览器启动失败：镜像缺少 Chromium，或 `/dev/shm`、内存不足。
- `[init/missing]` 非空：当前浏览器能力缺失，签名可能失败。
