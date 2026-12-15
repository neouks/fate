# Fate

基于 PI SDK 的任务协作平台，提供独立对话、任务规划与派发、MCP、Skill、字典和 SSH 终端。前端使用 Next.js，服务端使用 Node.js，数据存储使用 PostgreSQL。

## 安装与启动

从 [GitHub Releases](https://github.com/neouks/fate/releases) 按部署主机选择一个 ZIP。每个包都支持本地部署与 Docker 部署，另附同名 `.zip.sha256` 校验文件。

| 系统 | x64 / AMD64 | ARM64 | 解压后运行 |
| --- | --- | --- | --- |
| Windows | `windows_amd64.zip` | `windows_arm64.zip` | `fate.bat` |
| macOS | `darwin_amd64.zip` | `darwin_arm64.zip` | `./fate.sh` |
| Linux | `linux_amd64.zip` | `linux_arm64.zip` | `./fate.sh` |

安装 Python 3.8+ 后运行脚本，选择「部署」，再选择部署方式。

- **本地部署**需要 PostgreSQL 16+。按提示填写端口和数据库配置，启动器准备 Node.js 和项目依赖。
- **Docker 部署**需要 Docker Engine 或 Docker Desktop 及 Compose v2。镜像含数据库，启动时单独拉取，使用 Linux 容器。

已有安装请在原目录使用「在线更新」，详见[升级与旧版兼容](docs/updating.md)。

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
