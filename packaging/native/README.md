# Fate 可执行运行包

本包采用“可执行文件＋资源目录”，包含 Node.js 22.23.5、后端依赖和编译后的前端。
部署机器无需安装 Python、Node.js、npm，也不会在启动时下载依赖。请保留整个目录一起移动。

- Windows：运行 `fate.exe`。
- macOS / Linux：在终端运行 `./fate`。
- 首次启动按提示填写 PostgreSQL 地址、端口、库名、账号、密码和页面访问端口；密码正常显示，配置保存在 `config.json`。
- 修改数据库或部署端口：`fate.exe --configure` 或 `./fate --configure`，保存后重新启动生效。
- 检查运行时：`fate.exe --check-runtime` 或 `./fate --check-runtime`。

PostgreSQL 16+ 仍需自行准备。配置完成后启动服务，默认访问 `http://127.0.0.1:8787/`。
已有配置直接复用，无需再次交互。服务部署可使用 `SERIES_PG_DSN` 或 `SERIES_CONFIG` 指定配置。
`FATE_BIND` / `FATE_PORT` 设置页面地址和端口，`FATE_DATA_DIR` 设置数据目录；默认配置、数据位于运行包根目录。
按 Ctrl+C 停止。升级时保留 `config.json`、`data/` 和 PostgreSQL 数据库。

`runtime/` 是内置 Node.js，`resources/` 是应用与依赖，`skills/` 是内置技能。
这些目录不能与启动器分开。平台调用的外部工具（例如 Python、nmap、系统 shell）仍按实际任务需要安装。

发布时自动清理重复的后端工作区副本、其他平台的终端预编译文件、调试符号、
JavaScript source map、类型声明和指定依赖的演示媒体。保留目标平台的原生模块及辅助程序、
运行时源码、模型 SDK、技能、许可证和 npm/npx；无需额外选择精简模式。

## 构建

在源码仓库运行 `fate.sh` / `fate.bat`，选择本地部署 → 打包 release → 目标系统与架构。
也可使用 `python3 packaging/native/build.py --target linux-x64 --output artifacts/fate-native-linux-x64.zip`。

- Linux x64 / ARM64：构建机需要 Node.js 22.19+、Python 3 和 Docker/Buildx，可跨架构构建。
- macOS x64 / ARM64：在 macOS 上构建，需 Python 3、Xcode Command Line Tools，并能执行目标架构的 Node.js。Apple Silicon 构建 x64 时需 Rosetta。
- Windows x64 / ARM64：在 Windows 上构建，需 Python 3，并从目标架构的 MSVC Developer Command Prompt 运行。不要把其他架构的编译器输出当作目标包。

打包时从 Node.js 官方下载固定版本并校验 SHA-256，在目标环境安装原生模块，检查启动器文件架构并执行运行时自检后才输出 ZIP。
Windows/macOS 不支持在其他操作系统上直接构建原生包；Linux 使用 Docker 中的对应架构工具链。
Linux 包基于 Debian 12，要求 glibc 2.36+（如 Debian 12、Ubuntu 24.04），不适用于 Alpine/musl；此类环境使用 Docker 版。
macOS 启动器使用本地 ad-hoc 签名，未做 Apple Developer ID 公证；对外分发可在发布流程中补充签名、公证。Windows 包同样未配置发布者代码签名。
