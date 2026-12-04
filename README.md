<div align="center">

# FATE（pi 重构版）

AI 自主渗透测试系统 —— TypeScript / Node 22 + [pi SDK](https://github.com/earendil-works/pi)（@earendil-works/pi-coding-agent）+ Next.js 前端 + PostgreSQL

</div>

---

> 本仓库使用 TypeScript/pi 承接 ARTEX 的 Go/norma 后端。迁移基准是保留双图黑板、
> 资产锚点、角色分工、审批和任务生命周期，不能以“配置页存在”代替运行时接线。
> 已修复 worker 下发/领取、角色执行边界、会话恢复和流式活动链路，并接入 pi 原生
> MCP/技能加载、自定义工具及冷图投影。旧模块仍有迁移缺口，当前不宣称与 Go 版完全等价。
> 详见 [迁移复核、修复与缺口设计](docs/pi-core-reconciliation-20261017.md)。

## 快速开始

只需查看界面或在 Windows 上验证前端布局时，运行 Mock 预览脚本：

- Windows 双击 `packaging\mock-preview\start.cmd`。
- macOS / Linux 在仓库根目录运行 `sh packaging/mock-preview/start.sh`。

脚本会复用本机的 Node.js 22.19+ 和 npm。缺少合适版本时，会下载并校验 Node.js，缓存到 `artifacts/mock-preview/runtime`，再自动安装前端依赖并编译。Node.js 和 npm 依赖优先从 npmmirror 下载，失败时回退官方源。可通过 `FATE_NODE_MIRROR` 和 `FATE_NPM_REGISTRY` 指定首选源。

已有 Node.js 和 npm 时，也可以使用 `npm run build:mock` 仅编译，或用 `npm run start:mock -- --port 8090` 运行现有产物。默认端口为 8789，启动时可选择其他端口。Mock 预览使用内置数据。

直接运行根目录脚本，无需命令行参数：

```sh
./fate.sh       # macOS / Linux
```

Windows 双击 `fate.bat`，或在终端运行它。按菜单依次选择：

1. **部署方式**：本地部署 / Docker 部署。
2. **操作**：仅编译 / 仅打包 release。
3. 打包时选择目标系统与架构。

回车采用默认选项，菜单输入 `0` 退出。只编译或打包时不询问端口，也不启动服务。
内部出口代理由程序管理，无需配置代理端口；Docker 只映射页面访问端口。

源码构建需要 Python 3。选择本地编译时，脚本自动补齐 Node.js 和 npm，再安装 pnpm 及前后端依赖，并优先使用国内镜像。Docker 编译需要 Docker 和 Compose v2。编译完成后退出。

本地可执行包首次启动填写数据库配置和页面访问端口，密码正常显示，保存到 `config.json`。
之后运行 `./fate --configure`（Windows 为 `fate.exe --configure`）修改端口，重新启动生效。
PostgreSQL 16+ 需手动准备，也可使用 `FATE_PG_DSN`；`FATE_PORT` 环境变量可覆盖配置中的端口。

Docker 运行包的启动脚本询问并保存页面端口到 `.env`，自动导入应用镜像并拉取 PostgreSQL；已有数据库配置保留。
再次运行启动脚本即可修改端口。`docker compose logs -f fate` 查看日志，`docker compose down` 停止服务。
升级时保留 `.env`、`data/` 和 PostgreSQL 数据卷。

release 输出到 `artifacts/`，文件名带目标架构：

- **本地可执行版**：提供 `fate.exe`（Windows）或 `fate`（macOS / Linux），内置 Node.js、原生依赖和前端；目标机器无需安装 Python、Node.js 或 npm。整个目录一起迁移，运行后填写数据库配置。Linux x64 / ARM64 使用 Docker 构建；Windows / macOS 在对应系统和工具链中构建，详见 [可执行包说明](packaging/native/README.md)。
- **Docker 版**：可选 Linux amd64、arm64；通过 Buildx 构建并打包对应架构的应用镜像，启动时自动导入镜像并拉取 PostgreSQL，无需在部署机器重新编译。跨架构打包需要构建器支持目标平台。

本地包解压后运行 `fate` / `fate.exe`，Docker 包运行 `start.sh` / `start.cmd`。打包不包含本机配置、数据库或运行数据。

正式版本使用 `主版本.次版本.修订号`（当前为 `0.7.1`），Git 标签使用 `v0.7.1` 格式。
后端默认读取 `apps/server/package.json` 的版本；发布日期与 Git 提交号单独保存在发布记录中，不拼接到页面版本号。

```bash
# 1) 打包 Docker 运行包
./fate.sh                  # 菜单选择 Docker → 仅打包 release
# 解压生成的 ZIP 后运行其中的 start.sh，按提示填写部署端口。

# 2) 本地开发
pnpm install
docker run -d --name fate-pg -e POSTGRES_USER=fate -e POSTGRES_PASSWORD=fate \
  -e POSTGRES_DB=fate -p 127.0.0.1:5433:5432 postgres:16-alpine
cd apps/server && npx tsx src/index.ts -addr 127.0.0.1:8787   # API + 出口网关(:8788)
cd web && npm run dev                                          # 前端 :5173（/api 反代 8787）
```

配置：`FATE_PG_DSN` 环境变量或 `config.json`（见 `config.example.json`）；LLM 在
系统配置页填 profile，按服务商选择 OpenAI Chat Completions、OpenAI Responses 或 Anthropic 协议。

从旧版升级时，使用 `FATE` 和原密码登录。现有数据库连接和签名密钥可直接沿用，旧登录令牌在原有效期内可用。新的环境变量使用 `FATE_` 前缀，运行时仍识别旧前缀。本地开发如果继续使用原数据库，可用 `FATE_PG_DSN` 或 `FATE_CONFIG` 指定原来的连接。

根目录 Compose 的应用服务改名为 `fate`。已有部署应先用旧版 Compose 配置停止旧应用服务，沿用原项目名、数据库卷和数据库账号。若原部署依赖旧版的数据库默认值，在 `.env` 中明确填写原 `POSTGRES_USER` 和 `POSTGRES_DB` 后再启动。

独立对话 `/chat` 使用 FATE 的 Agent、模型配置与对话历史，支持新建和恢复会话、切换模型，以及查看上下文和用量。

工作区的「服务器交互」提供网页 SSH 终端和 SFTP 文件管理。Fate 后端需要能直连目标的 SSH 端口。首次连接时，请通过可信渠道核对 SSH 主机指纹。选择记住凭据时，加密密钥位于持久数据目录的 `ssh-credentials.key`，恢复数据库时需同时恢复该密钥。

远程访问请使用 HTTPS，反向代理需保留原始 `Host` 并转发 `/api/ssh/` 的 WebSocket 升级。若代理重写 `Host`，可用 `FATE_SSH_BROWSER_ORIGIN` 指定浏览器使用的完整站点来源，例如 `https://fate.example.org`。

## 仓库布局

| 目录 | 说明 |
| --- | --- |
| `apps/server/` | TS 后端：db 六 store / pi 适配层 / 领域工具 / 引擎四角色 / REST+SSE / 出口网关 |
| `web/` | Next.js 前端（独立 npm 工作流，`npm run build`） |
| `skills/` | 技能目录（SKILL.md，热加载） |
| `docs/` | 迁移复核及历史设计文档；旧文档需结合当前复核确认实现状态 |

## 架构速览

```
web (Next.js) ── REST/JWT/SSE ── Fastify ── Engine（事件驱动：debounce+心跳+worker池CAS领取）
                                              │
                 planner(无状态轮+持久化待办) worker(意图执行+断点续跑) mainagent(沟通/编排)
                                              │
                              ~20 领域工具（三通道写回：资产图/事实/漏洞）
                                              │
              PostgreSQL 双图黑板 ── 出口网关（CONNECT allowlist + 任务签名凭据 + bash 代理注入）
```

仅供授权测试与研究使用。
