# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

多人实时在线听歌 Web 应用：房间内通过**网易云音乐**或**Bilibili**搜索点播歌曲，全房间播放进度同步，附带聊天室、投票切歌、直播音频流（VRChat 场景）。私有化部署，参考自 [EveElseIf/MusicParty](https://github.com/EveElseIf/MusicParty)。

四个组成部分：
- **music-party-web/** — Vue 3 + Vite + Pinia + `@stomp/stompjs` 前端（SPA）
- **backend/** — NestJS（TypeScript）后端：REST + 自实现 STOMP 1.2 WebSocket 服务端
- **launcher/** — Wails（Go）Windows 一键启动器，内嵌 Node 运行时 + 后端 bundle + NeteaseCloudMusicApi + FFmpeg
- **部署** — Docker（三阶段构建）、GitHub Actions CI

> 详细部署文档、完整环境变量表格见 [README.md](README.md)。

## 常用命令

```bash
# 后端 (backend/)
pnpm install          # 安装依赖
pnpm run dev          # 开发模式（tsx watch 热重载）
pnpm run build        # tsc 编译 -> dist/
pnpm start            # node dist/main.js（读 backend/.env）
pnpm run bundle       # esbuild 打包 dist-bundle/server.cjs（供 launcher 内嵌）

# 前端 (music-party-web/)
pnpm install && pnpm run dev     # Vite 开发服务器 :5173（/api、/ws 代理到 :8080）
pnpm run build                   # 生产构建 -> dist/

# 启动器 (launcher/) — 本地构建见 build-local.ps1，CI 见 .github/workflows/
wails build -platform windows/amd64

# Docker
docker build -t music-party .    # 三阶段构建（无需本机 Node/pnpm）
docker-compose up -d             # 主应用 + 内置网易云 API
```

**包管理器**：本仓库统一用 **pnpm**（package.json 有 `packageManager` 锁定版本，CI/Docker 用 `corepack enable` + `--frozen-lockfile`）。唯一例外：CI 中第三方 `external-api-source`（NeteaseCloudMusicApiEnhanced）保持 npm——`pkg` 打包与 pnpm 符号链接不兼容。

## 架构

### 前端 ↔ 后端契约（改动前必读）

前端**只**通过两种通道与后端通信，协议必须保持兼容：

- **REST**（`/api/*`、`/radio/*`、`/media/*`）：音乐搜索/歌单/歌词、房间鉴权、管理员操作
- **STOMP WebSocket**（`/ws` 端点）：所有实时状态——订阅 `/topic/player/state`、`/topic/player/queue`、`/topic/users/online`、`/topic/chat`、`/topic/player/events`，个人队列 `/user/queue/*`；发布 `/app/*`（enqueue、control、chat 等）

关键实现点（`backend/src/websocket/`）：
- `stomp-protocol.ts` — 手写 STOMP 1.2 帧编解码 + 心跳协商（10s，与前端 `@stomp/stompjs` 匹配）
- `ws.gateway.ts` — 连接生命周期：CONNECT 时校验 `room-password`（错误发 ERROR 帧 body `INVALID_ROOM_PASSWORD`）、订阅注册、`/app/*` 路由、SubscribeMapping（订阅 `/topic/player/state` 等立即返回初始值）
- `ws-hub.ts` — 会话注册表，提供 `publish(topic)` / `sendToUser(session, queue)`（对应 Spring 的 convertAndSend / convertAndSendToUser）

### 后端核心流（Spring 思维迁移而来）

- **事件总线** `events/event-bus.ts` — 替代 Spring `ApplicationEventPublisher`。服务 `publish()` 事件，`websocket/ws.broadcaster.ts` 订阅并推送到 `/topic/*`。新增跨服务通知优先走事件总线，不要直接注入广播器
- **播放器状态机** `services/music-player.service.ts` — 1 秒 `setInterval` 循环驱动；`playHeadVersion` 版本号机制使 skip/stop 后的过期异步解析结果失效；进度 = `positionAnchor + (now - timestampAnchor)`（前端自行追帧）
- **队列** `services/music-queue-manager.service.ts` — 公平随机算法（按用户严格轮询 + 个人置顶优先）、全局/个人置顶两级语义
- **持久化** `services/queue-persistence.service.ts` — 每 60s 写 `data/queue-data.json`（queue + history + chatHistory）。**JSON 结构与旧 Java 版兼容**，旧数据可直接加载（`createQueueItem` 处理历史 `TOP-`/`USERTOP-` queueId 前缀）
- **平台 API** `services/api/` — `IMusicApiService` 抽象；网易云走外部 NeteaseCloudMusicApi，B 站直连官方 API（WBI 签名 + DASH 解析 + 本地缓存串行下载，3 秒冷却防风控）

### 关键注意事项

- **B 站风控（严重）**：所有 B 站请求必须带完整浏览器头（`Origin`、`Sec-Fetch-*`、`Accept-Language` 等），否则 playurl 接口返回 HTTP 412 HTML 风控页。README 明确"B站源极不稳定，建议能用网易云就用网易云"
- **网易云 API 双格式**：`NeteaseMusicApiService.toMusic()` 同时兼容原版（`dt`/`al`/`ar`）与 api-enhanced（`duration`/`album`/`artists`）响应格式
- **配置**：`backend/.env`（dotenv，不提交 git）+ 环境变量，优先级 环境变量 > .env > 默认值；变量名与 README 表格、Dockerfile、launcher 完全一致
- **安全**：`.env`、docker-compose 中的 Cookie/SESSDATA 是敏感凭据，绝不提交到 git

## 测试

无自动化测试套件。冒烟验证方式：起后端（`:8080`）后，用 `@stomp/stompjs` 脚本模拟前端完整流程（连接 → 订阅初始状态 → 点歌 → 状态广播 → 切歌 → 心跳保持），或用 curl 验证 REST。改协议层后必须验证前端 `music-party-web` 无需改动仍可工作。

## 发布流程

- push 到 `master` → CI 构建 Docker 镜像并推送到 Docker Hub `hyumerin/music-party`
- 打 `v*.*.*` tag → 额外构建 Windows EXE（内嵌 Node 运行时 + esbuild bundle + 前端 dist + ffmpeg）并发布到 GitHub Releases
- 镜像/EXE 的构建细节见 [build-and-release.yml](.github/workflows/build-and-release.yml)
