# Fate Docker 运行包

运行包包含指定架构的已编译应用镜像 `fate-image.tar`、Compose 配置、内置技能和启动脚本。
支持 Linux 容器 `amd64` / `arm64`，目标记录在 `release.json`。Windows / macOS 需 Docker Desktop，Linux 需 Docker Engine 和 Compose v2。

运行 `start.cmd`（Windows）、`start.command`（macOS）或 `./start.sh`（Linux）：

1. 自动生成 `.env` 和随机数据库密码。
2. 输入页面访问端口，默认使用上次配置或 `8787`，保存到 `.env`。
3. 自动导入包内应用镜像，无需在部署机器编译；缺少镜像包时直接报错，不自动编译。
4. 自动拉取对应架构的 PostgreSQL 镜像，创建数据库环境。
5. 启动服务并等待健康检查，输出页面访问地址。

再次运行启动脚本可修改部署端口。设置 `FATE_PORT` 环境变量可跳过端口交互；非交互运行沿用配置值。
首次运行需联网拉取 PostgreSQL 镜像。可在 `.env` 配置 `FATE_BIND` / `FATE_PORT`；数据库密码应使用 URL 安全字符。
升级时保留 `.env`、`data/` 和数据库卷 `fate_postgres-data`。
`docker compose logs -f fate` 查看日志，`docker compose down` 停止服务。

从源码仓库打包可用根目录交互菜单，或执行：

```sh
python3 packaging/full/build.py --platform linux/amd64 --output artifacts/fate-docker-amd64.zip
```

打包通过 Docker Buildx 实际构建所选架构，并校验镜像平台。跨架构构建需要 Buildx 支持对应平台的执行（Docker Desktop 通常已配置；Linux 可使用对应架构的构建节点或 QEMU）。
包中不包含本机数据库或凭据；应用镜像已打包，PostgreSQL 由启动脚本自动拉取。
