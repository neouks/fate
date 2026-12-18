# Docker 单容器部署

Fate 镜像包含静态前端、Node.js 后端、内置 Skill、Chromium 浏览器、两个浏览器 MCP、默认字典、基础命令行工具和 PostgreSQL 16。首次运行自动生成数据库密码、创建数据库并执行表结构初始化。模型 API 凭据由用户在网页设置，不包含在镜像中。自定义工具及额外 MCP 所需的软件仍按各自需求安装或挂载。

## 一条命令启动

```sh
docker run -d --name fate --restart unless-stopped --stop-timeout 90 -p 8787:8787 -v fate-data:/data ghcr.io/neouks/fate:latest
```

访问 `http://localhost:8787/` 完成首次设置。修改端口只需将 `8787:8787` 改为 `8080:8787`。只允许本机访问时使用 `127.0.0.1:8787:8787`。启动需要等待数据库就绪，可运行 `docker logs -f fate` 查看进度。

使用 Release 包时，在解压目录运行 `./fate.sh` 或 `fate.bat`，选择「部署 → Docker 部署」。默认拉取对应发布版本和架构的镜像。手工使用 Compose 可运行 `docker compose -f docker-compose.all-in-one.yml up -d --wait --wait-timeout 240`。默认仅本机访问；可在 `.env` 设置 `FATE_BIND=0.0.0.0`、`FATE_PORT=8080` 和 `FATE_IMAGE=已发布的版本标签`。

## 镜像不可用时

仓库需要完成镜像构建发布，并将 GHCR 包设为公开，匿名用户才能拉取。403、仓库未公开和标签未发布都不能靠创建本地 Compose 配置解决。

源码版启动器会优先拉取，失败后自动构建当前源码。手工构建与运行：

```sh
docker build -f packaging/docker/Dockerfile -t fate:local .
docker run -d --name fate --restart unless-stopped --stop-timeout 90 -p 8787:8787 -v fate-data:/data fate:local
```

离线交付可以在可联网的机器执行 `docker save fate:local | gzip > fate-image.tar.gz`，接收方运行 `docker load -i fate-image.tar.gz`，然后用同一镜像名称启动。镜像必须与目标机器架构匹配，不能把 ARM64 离线镜像当作 x64 原生镜像。Playwright 和 Chrome DevTools MCP 的程序、Chromium 和相关 Skill 依赖已装入镜像，启动和访问本地页面不需要下载软件；调用远程模型、搜索或访问外部网站仍需要网络。

## 数据与升级

一个持久卷包含：

- `/data/app`：应用文件、配置密钥、会话和证据。
- `/data/postgres`：PostgreSQL 数据文件。
- `/data/postgres-password`：随机生成的数据库密码。
- `/data/skills`：首次从镜像复制的内置 Skill 及后续用户修改。

停止时先等待 Fate 保存会话和用量，再停止 PostgreSQL。数据库异常退出时整个容器退出，交由 Docker 的重启策略恢复。不要只复制数据库目录而丢失密码文件。备份卷前先执行 `docker stop fate`；不要在数据库写入时直接复制目录。

Compose 部署在主机的原安装目录运行 `./fate.sh` 或 `fate.bat`，选择「在线更新 → Docker 部署」。旧版 Docker 独立包仍可运行 `./start.sh --update`（Windows 使用 `start.bat --update`）。启动器拉取最新正式版本镜像，通过就绪检查后保存固定版本标签，沿用原数据卷。直接用 `docker run` 创建的容器仍需按原命令和同一个卷名重建。不要删除数据卷，也不要运行 `docker compose down -v`。镜像固定 PostgreSQL 16，后续跨数据库主版本升级需要专门的数据迁移，不会自动用新版本覆盖现有目录。

## 已有双容器部署

原 `docker-compose.yml` 保留外部 PostgreSQL 配置。启动器发现已有 `.env` 的 `POSTGRES_PASSWORD` 和原数据库卷时沿用它，继续使用原数据库服务、账号、`pgdata` 卷、应用目录和 Skill 挂载。不要删除原 `.env` 后按全新安装启动。

一体镜像设置 `FATE_PG_DSN` 时会跳过内置 PostgreSQL，便于继续连接已有数据库。原 Compose 文件已设置兼容的数据目录，首次拉取失败仅留下密码配置、尚未创建数据库卷时，仍使用新单容器部署。不会自动把旧数据库迁入新卷。旧版本升级与新部署不共用一个“隐式迁移”过程。

## 镜像发布

主分支与版本标签触发 `.github/workflows/docker-image.yml`。先在 AMD64、ARM64 上验证新卷初始化、健康接口、重启、配置密钥保留和平滑关闭；通过后才推送多架构镜像。`latest` 跟随主分支，正式交付建议使用已验证的版本标签。GHCR 包公开设置仍需仓库维护者配置。

## 内置浏览器与字典

- Playwright MCP 0.0.86、Chrome DevTools MCP 1.16.0 使用系统 Chromium，以无界面、独立浏览器上下文启动；依赖版本由独立锁文件固定，首次调用不再运行 `npx` 下载。
- 两个 MCP 默认启用并绑定平台默认 Agent。已有镜像升级只把未修改的默认 `npx` 配置改成本地程序；保留用户自定义参数、环境变量、禁用状态和授权，已删除的 MCP 不会重新添加。
- Playwright CLI 0.1.25 和 API Recon 所需 Puppeteer 依赖也已安装。容器里的浏览器以 root 运行，因此默认关闭 Chromium 内部沙箱，依赖容器隔离；不需要 `--privileged` 或暴露调试端口。
- 镜像携带两类、9 本字典，共 8,956 条（用户名 6 本，密码 3 本），源自本次用户要求打包的现有字典。只包含名称、分类和条目，不包含本机数据库、任务记录、模型凭据或字典引用历史。
- Docker 与本地部署共用同一份默认字典。第一次使用此字典包时，只有字典库为空才自动导入；已有字典库整体保留。导入与初始化标记在同一数据库事务提交，之后重启或更新镜像都不会覆盖编辑或恢复删除。新安装无需手工导入字典。
- 发布检查验证镜像启动与内置资源存在；源码发布还在六个平台初始化默认浏览器工具。完整功能回归套件已从代码仓库移除。

## 部署失败与重试

部署会先检查 Docker 引擎，再逐个拉取应用和数据库镜像。拉取由 Docker 控制，启动器持续显示下载进度，可按 Ctrl+C 取消。Docker 报错时最多重试一次，最终失败会显示 Docker 的退出码和错误输出。拉取失败时可复用架构匹配的本地镜像，源码构建只在没有可用应用镜像时进行。缺少任一服务的镜像时，部署会在替换容器前停止。

离线机器可设置 `FATE_DOCKER_OFFLINE=1`，直接验证并使用本地镜像。同一配置目录只允许一个 Docker 部署进程。容器更新后必须通过健康检查才显示成功。健康检查失败时保留容器及数据卷，并显示服务状态，可用同一 Compose 配置查看 `logs --tail 80 fate` 后重新部署。不要用 `down -v` 排查问题，这会删除数据卷。

内置与外置 PostgreSQL 都会先检查连接，最多等待 180 秒后再启动 Fate。Skill 初始化标记与 Skill 一起持久化，容器重建不会恢复用户删除的文件。
