# Fate 完整服务运行包

本压缩包包含 Fate 后端、前端和内置技能的源码，通过 Docker Compose 在当前机器上
编译并运行。Windows 和 macOS 需要 Docker Desktop，Linux 需要 Docker Engine 和
Compose v2；Windows 请使用 Linux 容器。首次启动需要联网下载镜像和依赖。

解压后双击 Windows 的 `start.cmd` 或 macOS 的 `start.command`；Linux 在终端执行
`./start.sh`。首次运行会自动生成 `.env` 和随机数据库口令，然后构建镜像并启动服务。
打开 `http://127.0.0.1:8787/` 完成初始化。可参考 `.env.example` 修改监听地址和端口。
自行修改 `POSTGRES_PASSWORD` 时请使用 URL 安全字符，因为它也会进入数据库连接串。

默认只监听本机。需要远程访问时，请在 Fate 前部署 HTTPS 反向代理。PostgreSQL 数据
保存在 Docker 卷 `fate_postgres-data`；应用数据和 JWT 密钥保存在 `data/`，备份和升级
时应同时保留两者。`skills/` 挂载到容器内；LLM 配置在平台设置页填写。

常用命令：`docker compose logs -f fate` 查看日志，`docker compose down` 停止服务，
`docker compose up -d --build --wait` 在更新源码后重新构建并启动。

一键编译打包：在 Fate 源码仓库的 `packaging/full/` 运行 `build-package.sh` 或
`build-package.cmd`，也可以在仓库根目录运行
`python3 packaging/full/build.py --source . --output artifacts/fate-full.zip`。
该脚本先用 Docker 编译并验证当前架构的镜像，再生成跨系统源码 ZIP。ZIP 中也包含
打包脚本。目标机器首次运行时会针对其 CPU 架构重新编译，避免混用原生 Node 模块。
