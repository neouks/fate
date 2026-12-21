# 平台与交付兼容性

## 源码部署

源码包不包含宿主机器的 node_modules 或浏览器二进制。前后端和浏览器工具依据锁文件在运行机器安装，不能把 Windows 的依赖目录复制到 Linux，或在 x64 与 ARM64 之间共用原生模块。

| 平台 | 首次部署环境 |
| --- | --- |
| Windows x64 / ARM64 | Python 3.8+、PostgreSQL 16+；PI 原生 Bash 与自定义 Bash 工具需要 Git for Windows。其他会话的自动解释器可以使用 PowerShell。 |
| Linux x64 / ARM64 | Python 3.8+、PostgreSQL 16+、Bash；node-pty 在 Linux 本地安装时需要 make 和 C++ 编译器，例如 Debian/Ubuntu 的 `build-essential`。Chromium 还需要对应发行版的系统共享库。 |
| macOS x64 / ARM64 | Python 3.8+、PostgreSQL 16+；原生依赖优先使用对应架构的预编译文件，无法使用时需安装 Xcode Command Line Tools。 |

直接运行 `./fate.sh` 或 `fate.bat` 会打开部署菜单。自动化可在同一入口使用以下命令。

```sh
./fate.sh deploy --mode local --home /path/to/fate-data
./fate.sh deploy --mode docker --home /path/to/fate-data --offline
./fate.sh update --mode local --home /path/to/fate-data
./fate.sh update --mode docker --home /path/to/fate-data
```

Windows 使用相同参数，例如 `fate.bat deploy --mode local --home "D:\Fate Data"`。本地命令使用配置目录中的 `config.json` 或环境变量 `FATE_PG_DSN`。已有构建会直接复用，可用 `--rebuild` 重新安装依赖并构建。`--offline` 使用已存在的镜像，查询在线发布仍需要网络。配置及缓存目录应位于源码目录外，源码包可以移动，跨平台时由部署入口按当前系统重建依赖。

Linux 本地部署和在线更新在安装后端依赖前会检查 `node-pty` 所需的编译工具。缺少工具时，启动器会通过系统包管理器安装并复查，然后继续构建。普通用户通过 `sudo` 安装，交互终端按系统要求输入密码。无人值守的部署需要以管理员权限运行，或由管理员预先配置允许相应命令的免密码 sudo。复用已验证的依赖缓存时可直接构建或启动。

启动器可下载 Node.js 22.19+，优先复用本机 Chrome/Edge，找不到时下载 Chromium。Alpine 等 musl 系统应先通过发行版包管理器安装 Node.js、npm、Chromium 和构建工具，官方 Node.js Linux 下载包面向 glibc。浏览器缺少共享库时需要安装 Playwright 要求的系统依赖；不支持其浏览器下载的发行版可通过 `FATE_BROWSER_EXECUTABLE_PATH` 指向本机兼容 Chromium。

启动器把实际使用的 Python 绝对路径作为 `FATE_PYTHON_EXECUTABLE` 传给服务，并启用 UTF-8。在 Bash 中使用 `"$FATE_PYTHON_EXECUTABLE" script.py`，PowerShell 中使用 `& $env:FATE_PYTHON_EXECUTABLE script.py`。系统设置中显式配置的 Python 路径优先级更高。

默认 MCP 使用 Node 的绝对路径与参数数组启动，路径可以含空格与中文。内置 Skill 通过 `NODE_PATH` 和 `CHROMIUM` 复用已安装的浏览器工具；脱离 Fate 单独执行 Skill 时需自行提供这些依赖。Shell 示例必须转换成当前解释器的语法。

Windows PowerShell/cmd 调用 Playwright CLI 时使用 `playwright-cli.cmd`，避免命中受执行策略限制的 npm `.ps1` 启动文件；Bash 中使用 `playwright-cli`。无需修改用户的 PowerShell 执行策略。

Linux 本地默认使用 Chromium 沙箱。系统禁止用户命名空间时，启动检查会提前提示；可配置系统允许该浏览器使用沙箱，或在已隔离的环境显式设置 `PLAYWRIGHT_MCP_SANDBOX=false`。该选项同时作用于启动检查和两个内置浏览器 MCP。

浏览器组件初始化失败会写入启动日志，基础服务仍可使用。修复浏览器依赖后重新启动即可再次初始化。Node.js 缓存损坏时，在校验新副本及 npm 后才替换原缓存。

本地在线更新只接受 GitHub 的正式发布和通过 SHA-256 校验的交付包。网页和命令行使用同一更新程序。构建失败会恢复依赖及产物，候选启动失败还会恢复源码。若候选可能已经运行数据库迁移，旧服务保持关闭，需先核对兼容性。配置目录下 `logs` 保存更新和服务启动日志。

## Docker 部署

唯一构建入口为 `packaging/docker/Dockerfile`，镜像平台为 `linux/amd64` 和 `linux/arm64`。Windows/macOS 通过 Docker Desktop 的 Linux 容器运行同一镜像，不提供 Windows Server 容器镜像。离线镜像必须与 Docker 引擎架构一致。

镜像内置 PostgreSQL、Chromium、浏览器 MCP、Skill 依赖及字典；原生依赖和浏览器依赖均在目标镜像架构安装。持久数据使用 Docker 卷。默认字典与 Skill 首次初始化后保留用户修改和删除；发布新的模板不会无条件覆盖现有 Skill，需由管理员核对更新。

首次部署使用内置 PostgreSQL。升级现有 Compose 项目时按实际数据卷识别模式，并在 `.env` 旁记录项目名、数据库模式和数据卷名。找不到已绑定的卷或发现两个可用数据库卷时，部署会停止并给出原因。迁移部署时一并保留数据库卷和这份模式记录。

Docker 更新仅切换应用容器，健康检查通过后保存新镜像版本。候选未接触数据库时，启动失败会恢复之前的镜像和原卷；旧镜像缺少启动标记或候选可能触及数据库时，脚本保留旧镜像、停止候选并留下 `.env.fate-docker.json.pending`。诊断期间保留该记录和数据卷，避免下一次部署覆盖现场。旧版独立 PostgreSQL 部署仍使用其原有数据和 Skill 挂载，Docker Desktop 需要能够访问这些宿主路径。

部署会提前检查 Web 端口映射和其他 Docker 容器占用的端口。若切换中断且原应用容器从未被替换，再次运行部署命令即可重试。若新容器已通过健康检查但版本记录写入失败，重试时会核对同一容器与镜像并补记版本，无需重启。容器状态无法和记录对应时会保留现场，需先核对数据库迁移和原卷。

## 发布验证

`source-compat.yml` 在 Windows、Linux、macOS 的 x64/ARM64 runner 上生成并解压真实交付包，在中文和空格路径安装依赖、构建前后端、检查启动器及初始化默认 MCP、Skill 和浏览器依赖。

两种 Linux 架构的容器发布检查使用真实镜像和隔离持久卷，验证首次启动、健康接口、重启以及平滑停止。可在开发仓库运行 `node --test packaging/local/*.test.mjs` 和 `python3 -B -m unittest discover -s packaging/release -p 'test_*.py'`，覆盖构建回滚、运行时缓存修复及更新协调。每次发布以该提交的 CI 结果和实际下载文件为准。
