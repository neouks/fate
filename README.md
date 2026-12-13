# Fate

基于 PI SDK 的任务协作平台，提供独立对话、任务规划与派发、MCP、Skill、字典和 SSH 终端。前端使用 Next.js，服务端使用 Node.js，数据存储使用 PostgreSQL。

## 安装与启动

从 [GitHub Releases](https://github.com/neouks/fate/releases) 下载与系统、架构对应的交付包：

| 交付方式 | 文件 | 环境 |
| --- | --- | --- |
| 本地源码 | `fate-source-平台.zip` | Python 3.8+、PostgreSQL 16+；启动器准备 Node.js 和项目依赖 |
| Docker | `fate-docker-平台.zip` | Python 3.8+、Docker Engine / Docker Desktop、Compose v2 |

每个 ZIP 都附带 SHA-256 校验文件。Windows、Linux、macOS 均提供 x64 和 ARM64 包；Docker 使用 Linux 容器。

源码部署：Linux/macOS 运行 `./fate.sh`，Windows 运行 `fate.bat`，选择“部署 → 本地部署”，填写端口和数据库配置。Docker 交付包运行 `./start.sh` 或 `start.bat`；从源码目录也可以选择 Docker 部署。

首次访问页面设置管理员密码，没有内置默认登录密码。已有依赖与构建产物可直接运行；更新代码后选择更新构建。首次安装所需编译器、Git Bash 和浏览器共享库见[平台兼容性](docs/platform-compatibility.md)。

## 数据与配置

本地部署将配置、依赖、构建产物和运行数据存放在用户目录：

- Windows：`%APPDATA%\Fate`
- macOS：`~/Library/Application Support/Fate`
- Linux：`${XDG_CONFIG_HOME:-~/.config}/fate`

可通过 `FATE_HOME` 指定目录。应用配置以 `config.json` 为准；清理源码时不要删除数据库、配置、会话或任务附件。Docker 使用持久卷保存数据。

## 项目结构

- `apps/server/`：服务端源码及构建脚本。
- `web/`：前端源码、静态资源和模板许可证。
- `packaging/`：本地启动、Docker 和 Release 打包工具。
- `skills/`：内置 Skill 及其运行脚本。
- `patches/`：依赖补丁，与锁文件一起交付。
- `docs/`：部署、更新、发布和交付说明。

## 文档

- [Docker 部署](docs/docker.md)
- [在线更新](docs/updating.md)
- [平台兼容性](docs/platform-compatibility.md)
- [交付与清理规范](docs/delivery.md)
- [版本发布流程](docs/releasing.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)

开发构建使用根目录固定的 pnpm 版本及前端 npm 锁文件；不要混用锁文件或复制其他平台的依赖目录。后端开发说明见 [apps/server/README.md](apps/server/README.md)。
