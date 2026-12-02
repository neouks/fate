# Fate 本地运行包

运行包包含编译后的后端和前端，目标平台及架构记录在 `release.json`。
支持 Linux、macOS、Windows 的 x64 / ARM64；请安装与目标匹配的 Node.js 22.19+（含 npm）及 Python 3。
启动时会检查 Node.js 的平台与架构，不匹配会直接退出。

1. 手动准备 PostgreSQL 16+ 数据库和账户，可部署在本机或远端。
2. Windows 运行 `start.cmd`，macOS 运行 `start.command`，Linux 运行 `./start.sh`。
3. 根据提示输入数据库地址、端口、库名、账号和密码，密码输入不回显。配置保存在 `config.json`，下次可直接复用或修改。也可使用 `SERIES_PG_DSN` 环境变量。
4. 首次启动自动下载后端 npm/pnpm 依赖，然后运行服务，访问 `http://127.0.0.1:8787/`。

包内不带构建机的 `node_modules`：`node-pty` 等原生依赖在目标机器安装，避免跨架构混用。
因此首次启动需要联网；没有可用预编译模块时，还需 Python 及 C/C++ 构建工具（Windows 为 Visual Studio C++ Build Tools）。
前端已经编译，无需在目标机器安装前端依赖或重新编译前端。

HTTP 地址和端口可通过 `config.json` 的 `server.host` / `server.port` 或 `FATE_BIND` / `FATE_PORT` 设置。
内部出口代理自动分配端口。按 Ctrl+C 停止服务；升级时保留 `config.json`、`data/` 及 PostgreSQL 数据库。

从源码仓库打包可用根目录交互菜单，或执行：

```sh
python3 packaging/native/build.py --target linux-arm64 --output artifacts/fate-native-linux-arm64.zip
```

`--target` 支持 `linux-x64`、`linux-arm64`、`darwin-x64`、`darwin-arm64`、`win32-x64`、`win32-arm64`。
打包会编译平台无关的 JavaScript 和静态页面，写入目标信息，不包含本机配置、数据库或原生依赖。
