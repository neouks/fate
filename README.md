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

直接运行根目录脚本，无需命令行参数：

```sh
./fate.sh       # macOS / Linux
```

Windows 双击 `fate.bat`，或在终端运行它。两个入口均需要 Python 3.8 或更高版本。回车采用默认选项，菜单输入 `0` 退出。

首层菜单选择「部署」或「发布 Release」。部署再选择本地或 Docker；发布先选择目标系统与架构，再选择 Docker 交付包或本地源码构建包，每次仅在用户配置目录的 `artifacts/releases/` 生成所选的一种。Docker 包只含 Compose 配置、启动脚本和 `skills`，启动时拉取对应架构的镜像；默认 `latest` 可能与当前源码不同，正式交付应设置对应版本的 `FATE_IMAGE`。源码包保留本地构建所需的源码、锁文件、补丁和部署脚本，不含已安装依赖、构建缓存、配置密钥及数据库数据；目标机器首次启动需安装依赖。发布过程不编译二进制，也不上传远端 Release。

- **本地部署**。准备 PostgreSQL 16+，按提示选择服务端口并配置数据库，或使用 `FATE_PG_DSN`。配置保存在用户配置目录的 `config.json`。首次启动自动准备 Node.js、npm、pnpm 和前后端依赖，并编译后运行。更新代码后选「更新构建并运行」，前后端各自复用匹配锁文件和当前平台的依赖。已有构建产物时，「直接运行服务」会启动当前产物。依赖损坏时可选择重新安装。按 Ctrl+C 停止。
- **Docker 部署**。需要 Docker 和 Compose v2。脚本从镜像仓库拉取 Fate 和 PostgreSQL，在用户配置目录的 `.env` 中保存随机数据库密码，并在后台启动。默认 Fate 镜像为 `ghcr.io/neouks/fate:latest`，可通过 `FATE_IMAGE` 指定其他镜像。可用 `FATE_PORT` 修改访问端口，默认 `8787`。运行 `docker compose logs -f fate` 查看日志，`docker compose down` 停止服务。

推送 `main` 或 `v*` 标签后，GitHub Actions 将发布对应的 GHCR 镜像。首次发布后需将 GHCR 包的可见性设为公开，其他机器才能直接拉取。

升级时保留配置、`data/` 和 PostgreSQL 数据。

本地配置、业务数据、发布产物、Node.js、项目依赖和构建结果统一保存在用户配置目录。默认位置为 Windows 的 `%APPDATA%\Fate`、macOS 的 `~/Library/Application Support/Fate`，以及 Linux 的 `$XDG_CONFIG_HOME/fate`（默认 `~/.config/fate`）。可通过 `FATE_HOME` 指定整个目录，迁移机器时一并备份它和 PostgreSQL 数据库。旧项目中的 `config.json`、`.env`、`data/`、`artifacts/`、`apps/server/data/`、`apps/server/dist/`、`web/out/` 和 `web/.next*` 在首次启动时迁出，原位置保留目录链接供现有工具使用；Windows 文件配置通过新位置读取。若新旧路径均有内容，启动器会停止并要求人工核对，不覆盖数据。`FATE_CACHE_DIR` 可继续单独指定依赖缓存位置；默认缓存位于配置目录的 `cache/`。删除 `cache/` 后需重新构建安装依赖。

正式版本使用 `主版本.次版本.修订号`（当前为 `0.7.1`），Git 标签使用 `v0.7.1` 格式。
后端默认读取 `apps/server/package.json` 的版本；发布日期与 Git 提交号单独保存在发布记录中，不拼接到页面版本号。

```bash
# 本地开发
pnpm install
docker run -d --name fate-pg -e POSTGRES_USER=fate -e POSTGRES_PASSWORD=fate \
  -e POSTGRES_DB=fate -p 127.0.0.1:5433:5432 postgres:16-alpine
cd apps/server && npx tsx src/index.ts -addr 127.0.0.1:8787   # API + 出口网关(:8788)
cd web && npm run dev                                          # 前端 :5173（/api 反代 8787）
```

配置：`FATE_PG_DSN` 环境变量或用户配置目录的 `config.json`（见 `config.example.json`）；LLM 在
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

## 版本与更新日志

在「设置 → 关于」查看当前 Fate 版本及历次更新。版本使用 `MAJOR.MINOR.PATCH`，更新日志统一按 Features、Changed、Fixed 编写，描述用户能感知的变化。开发和发布时请同步维护 [CHANGELOG.md](CHANGELOG.md)，完整流程与模板见 [版本发布说明](docs/releasing.md)。
