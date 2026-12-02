<div align="center">

# SERIES（pi 重构版）

AI 自主渗透测试系统 —— TypeScript / Node 22 + [pi SDK](https://github.com/earendil-works/pi)（@earendil-works/pi-coding-agent）+ Next.js 前端 + PostgreSQL

</div>

---

> 本仓库使用 TypeScript/pi 承接 ARTEX 的 Go/norma 后端。迁移基准是保留双图黑板、
> 资产锚点、角色分工、审批和任务生命周期，不能以“配置页存在”代替运行时接线。
> 已修复 worker 下发/领取、角色执行边界、会话恢复和流式活动链路，并接入 pi 原生
> MCP/技能加载、自定义工具及冷图投影。旧模块仍有迁移缺口，当前不宣称与 Go 版完全等价。
> 详见 [迁移复核、修复与缺口设计](docs/pi-core-reconciliation-20261017.md)。

## 快速开始

直接运行根目录脚本，无需命令行参数：

```sh
./fate.sh       # macOS / Linux
```

Windows 双击 `fate.bat`，或在终端运行它。按菜单依次选择：

1. **部署方式**：本地部署 / Docker 部署。
2. **操作**：编译并运行服务 / 仅编译 / 仅打包 release。
3. 选择运行时，输入页面访问端口（默认 `8787`），选择仅本机或允许其他设备访问。

回车采用默认选项，菜单输入 `0` 退出。只编译或打包时不询问端口，也不启动服务。
内部出口代理由程序管理，无需配置代理端口；Docker 只映射页面访问端口。

需要 Python 3；本地部署还需 Node.js 22.19+（含 npm）及 PostgreSQL 16+，Docker 部署需 Docker 和 Compose v2。
本地首次运行会生成 `config.json` 并退出，填写数据库配置后重跑；也可通过 `SERIES_PG_DSN`
指定数据库。本地运行按 Ctrl+C 停止。

Docker 首次运行自动生成含随机数据库密码的 `.env`，已有文件保持不变。
`docker compose logs -f series` 查看日志，`docker compose down` 停止服务。
升级时保留 `.env`、`data/` 和 PostgreSQL 数据卷。

release 先完成编译验证，再生成跨平台**源码 ZIP**：本地包为 `artifacts/fate-native.zip`，
Docker 包为 `artifacts/fate-full.zip`。解压后使用包内 `start.sh` / `start.cmd` 启动，
首次需要联网安装依赖并编译。打包不包含本机配置、数据库或运行数据。

正式版本使用 `主版本.次版本.修订号`（当前为 `0.7.1`），Git 标签使用 `v0.7.1` 格式。
后端默认读取 `apps/server/package.json` 的版本；发布日期与 Git 提交号单独保存在发布记录中，不拼接到页面版本号。

```bash
# 1) 数据库 + 完整服务（docker compose）
./fate.sh                  # 菜单选择 Docker → 编译并运行服务
# → http://localhost:8787（首次 /api/auth/init 或页面 /setup 设置口令）

# 2) 本地开发
pnpm install
docker run -d --name series-ts-pg -e POSTGRES_USER=series -e POSTGRES_PASSWORD=series \
  -e POSTGRES_DB=series -p 127.0.0.1:5433:5432 postgres:16-alpine
cd apps/server && npx tsx src/index.ts -addr 127.0.0.1:8787   # API + 出口网关(:8788)
cd web && npm run dev                                          # 前端 :5173（/api 反代 8787）
```

配置：`SERIES_PG_DSN` 环境变量或 `config.json`（见 `config.example.json`）；LLM 在
系统配置页填 profile，按服务商选择 OpenAI Chat Completions、OpenAI Responses 或 Anthropic 协议。

工作区的「服务器交互」提供网页 SSH 终端和 SFTP 文件管理。Fate 后端需要能直连目标的 SSH 端口。首次连接时，请通过可信渠道核对 SSH 主机指纹。选择记住凭据时，加密密钥位于持久数据目录的 `ssh-credentials.key`，恢复数据库时需同时恢复该密钥。

远程访问请使用 HTTPS，反向代理需保留原始 `Host` 并转发 `/api/ssh/` 的 WebSocket 升级。若代理重写 `Host`，可用 `SERIES_SSH_BROWSER_ORIGIN` 指定浏览器使用的完整站点来源，例如 `https://fate.example.org`。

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
