# Fate 本机运行包

本运行包不使用 Docker。Windows、macOS、Linux 上需先安装 Node.js 22.19+（含 npm）
和 PostgreSQL 16+。首次启动需要联网安装 Node 依赖并编译原生模块；如果系统没有
可用的预编译 `node-pty`，还需要对应平台的 C/C++ 构建工具。

1. 准备 PostgreSQL 数据库和账户，例如数据库 `fate`、用户 `fate`。
2. 运行 `start.cmd`（Windows）、`start.command`（macOS）或 `./start.sh`（Linux）。
3. 首次运行会生成 `config.json`。填写 `database` 连接信息后再次运行启动脚本。
4. 打开 `http://127.0.0.1:8787/` 完成平台初始化。

也可以设置 `SERIES_PG_DSN` 环境变量代替 `config.json` 的数据库字段。
`config.example.json` 包含 HTTP、出口代理和 PostgreSQL 示例配置。启动脚本在首次
运行时自动编译后端和前端；更新源码后可运行 `node launcher.mjs build` 强制重编。
应用数据、会话和 JWT 密钥保存在 `data/`，升级前应备份该目录及 PostgreSQL 数据库。
停止服务时在运行窗口按 Ctrl+C。

在 Fate 仓库的 `packaging/native/` 运行 `build-package.sh` 或
`build-package.cmd`，会在当前系统编译验证，然后生成新的跨平台源码 ZIP。也可运行
`python3 packaging/native/build.py --source . --output artifacts/fate-native.zip`。
目标机器仍需针对其操作系统和 CPU 架构首次编译，压缩包不含其他系统的二进制模块。
