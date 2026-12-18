# 平台与交付兼容性

## 源码部署

源码包不包含宿主机器的 node_modules 或浏览器二进制。前后端和浏览器工具依据锁文件在运行机器安装，不能把 Windows 的依赖目录复制到 Linux，或在 x64 与 ARM64 之间共用原生模块。

| 平台 | 首次部署环境 |
| --- | --- |
| Windows x64 / ARM64 | Python 3.8+、PostgreSQL 16+；PI 原生 Bash 与自定义 Bash 工具需要 Git for Windows。其他会话的自动解释器可以使用 PowerShell。 |
| Linux x64 / ARM64 | Python 3.8+、PostgreSQL 16+、Bash；node-pty 在 Linux 本地安装时需要 make 和 C++ 编译器，例如 Debian/Ubuntu 的 `build-essential`。Chromium 还需要对应发行版的系统共享库。 |
| macOS x64 / ARM64 | Python 3.8+、PostgreSQL 16+；原生依赖优先使用对应架构的预编译文件，无法使用时需安装 Xcode Command Line Tools。 |

Linux 本地部署和在线更新在安装后端依赖前会检查 `node-pty` 所需的编译工具。缺少工具时，启动器会通过系统包管理器安装并复查，然后继续构建。普通用户通过 `sudo` 安装，交互终端按系统要求输入密码。无人值守的部署需要以管理员权限运行，或由管理员预先配置允许相应命令的免密码 sudo。复用已验证的依赖缓存时可直接构建或启动。

启动器可下载 Node.js 22.19+，优先复用本机 Chrome/Edge，找不到时下载 Chromium。Alpine 等 musl 系统应先通过发行版包管理器安装 Node.js、npm、Chromium 和构建工具，官方 Node.js Linux 下载包面向 glibc。浏览器缺少共享库时需要安装 Playwright 要求的系统依赖；不支持其浏览器下载的发行版可通过 `FATE_BROWSER_EXECUTABLE_PATH` 指向本机兼容 Chromium。

启动器把实际使用的 Python 绝对路径作为 `FATE_PYTHON_EXECUTABLE` 传给服务，并启用 UTF-8。在 Bash 中使用 `"$FATE_PYTHON_EXECUTABLE" script.py`，PowerShell 中使用 `& $env:FATE_PYTHON_EXECUTABLE script.py`。系统设置中显式配置的 Python 路径优先级更高。

默认 MCP 使用 Node 的绝对路径与参数数组启动，路径可以含空格与中文。内置 Skill 通过 `NODE_PATH` 和 `CHROMIUM` 复用已安装的浏览器工具；脱离 Fate 单独执行 Skill 时需自行提供这些依赖。Shell 示例必须转换成当前解释器的语法。

Windows PowerShell/cmd 调用 Playwright CLI 时使用 `playwright-cli.cmd`，避免命中受执行策略限制的 npm `.ps1` 启动文件；Bash 中使用 `playwright-cli`。无需修改用户的 PowerShell 执行策略。

Linux 本地默认使用 Chromium 沙箱。系统禁止用户命名空间时，启动检查会提前提示；可配置系统允许该浏览器使用沙箱，或在已隔离的环境显式设置 `PLAYWRIGHT_MCP_SANDBOX=false`。该选项同时作用于启动检查和两个内置浏览器 MCP。

## Docker 部署

唯一构建入口为 `packaging/docker/Dockerfile`，镜像平台为 `linux/amd64` 和 `linux/arm64`。Windows/macOS 通过 Docker Desktop 的 Linux 容器运行同一镜像，不提供 Windows Server 容器镜像。离线镜像必须与 Docker 引擎架构一致。

镜像内置 PostgreSQL、Chromium、浏览器 MCP、Skill 依赖及字典；原生依赖和浏览器依赖均在目标镜像架构安装。持久数据使用 Docker 卷。默认字典与 Skill 首次初始化后保留用户修改和删除；发布新的模板不会无条件覆盖现有 Skill，需由管理员核对更新。

## 发布验证

`source-compat.yml` 在 Windows、Linux、macOS 的 x64/ARM64 runner 上生成并解压真实交付包，在中文和空格路径安装依赖、构建前后端、检查启动器及初始化默认 MCP、Skill 和浏览器依赖。

两种 Linux 架构的容器发布检查使用真实镜像和隔离持久卷，验证首次启动、健康接口、重启以及平滑停止。代码仓库已移除测试套件，不再宣称这些发布检查覆盖所有功能回归。每次发布应以该提交的 CI 结果和实际下载文件为准。
