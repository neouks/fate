# 在线更新

系统设置的“关于”页可检查 GitHub Releases 中的最新正式版本。本地部署发现新版本后，可点击“更新并重启”：服务先准备更新文件，再平滑停服、构建并自动启动。更新期间页面会显示进度，完成后自动刷新。更新日志保存在用户配置目录的 `logs/update-任务编号.log`。更新器优先下载附带 SHA-256 校验的 Release 包；Release 地址不可达时尝试 GitHub 官方标签源码归档，并核对包内版本。更新器使用平台配置的代理或环境变量中的 HTTPS 代理，不读取 Windows 注册表代理设置。

Docker 容器无法直接控制宿主机的 Compose 和数据卷；Docker 部署仍从部署主机运行更新命令。

## 本地源码部署

在 Release 源码交付包目录运行 `fate.sh`（Windows 运行 `fate.bat`），选择“在线更新 → 本地源码部署”。更新前先停止正在运行的 Fate 服务。启动器下载与本机系统架构对应的源码包及 SHA-256 校验文件，核对版本后替换源码并编译。构建失败会恢复原源码和原构建产物；成功后启动新版本。旧源码保留在安装目录同级的 `.previous-v旧版本` 目录，确认运行正常后可以自行归档。

从 `v0.11.2` 或更早的 Release 安装升级时，旧启动菜单尚无“在线更新”。先从最新 Release 下载 `fate-updater.py`，在部署主机运行 `python3 fate-updater.py source /绝对路径/旧版Fate安装目录`，更新完成后运行新版 `fate.sh` 或 `fate.bat`。自定义配置目录时加 `--home /绝对路径/配置目录`。


Git 工作区一键更新仅支持干净的 `main` 分支，拉取正式标签后执行快进更新和构建。存在未提交改动时会拒绝更新，不覆盖开发文件。命令行更新仍可先提交或保留改动，再用 Git 快进更新源码并运行原有“更新构建并运行”入口。

配置、数据库、任务数据、依赖缓存和构建产物保存在用户配置目录，不放进 Release 包。更新时沿用原路径，不能删除这些目录。

## Docker 部署

从源码启动的部署，在部署主机运行 `fate.sh` 或 `fate.bat`，选择“在线更新 → Docker 部署”。Docker 交付包运行 `./start.sh --update`（Windows 运行 `start.bat --update`）。启动器读取最新正式 Release，拉取 `ghcr.io/neouks/fate:v版本号`，通过 Compose 就绪检查后才把镜像标签写入 `.env`。原数据卷与数据库配置沿用；拉取失败不会改写镜像配置，也不会删除数据卷。

从 `v0.11.2` 或更早的 Docker 交付包升级时，先从最新 Release 下载 `fate-updater.py`，运行 `python3 fate-updater.py docker /绝对路径/原Docker交付包目录`。继续在原目录部署，才能沿用该 Compose 项目和数据卷；不要把新交付包解压到另一个目录后直接启动来代替升级。

直接用 `docker run` 创建的容器没有 Compose 配置，由管理员按原端口、挂载卷和环境变量重建容器。更新时必须复用原数据卷，不要执行 `docker compose down -v`。

## 发布文件

每个正式版本的 GitHub Release 附带六个平台的 `fate-source-平台.zip` 和 `fate-docker-平台.zip`，以及各自的 `.zip.sha256` 校验文件。Docker 镜像同时按版本标签发布；若镜像发布工作流失败，Release 页面可见不等于镜像已可用，应以镜像工作流和实际拉取结果为准。
