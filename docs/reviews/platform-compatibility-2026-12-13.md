# 交付与内置资源跨平台审查

审查范围：源码发布包、Docker 构建与发布门禁、本地启动器、默认 MCP 路径管理、两项内置 Skill、字典初始化与导出。目标平台为 Windows、Linux、macOS 的 x64/ARM64；Docker 使用 Linux 容器。

## 已修复的问题

| 级别 | 问题与触发条件 | 修复 |
| --- | --- | --- |
| P1 | 发布只依赖 Linux 镜像冒烟任务，Windows 测试失败或源码包漏文件仍可能发布。 | 发布等待 Windows 回归、六平台实际源码包构建及浏览器测试；默认资源增加真实 PostgreSQL 回归。 |
| P1 | `apps/server/Dockerfile` 与正式镜像实现分叉，未交付完整内置资源，前端构建辅助文件也不完整。 | 删除无调用方的旧入口，统一使用 `packaging/docker/Dockerfile`。 |
| P2 | Windows 打包 Linux/macOS 交付时继承 CRLF 和宿主权限，Shell 启动脚本可能无法执行。 | ZIP 固定 Shell 的 LF/0755 与批处理文件的 CRLF；Git 工作区也约束对应换行。 |
| P2 | 已排除的生成目录若是符号链接，源码打包仍提前报错。 | 先排除开发/生成目录，再校验真正交付文件中的链接。 |
| P2 | Windows 通过 `py` 启动后，实际 Python 可能不在 PATH，工具可能找到系统商店占位程序。 | 传递启动器的真实解释器路径与 UTF-8 配置，工具优先复用；显式用户配置仍优先。 |
| P2 | API Recon 的部分文本文件使用系统编码，中文/emoji 在部分 Windows 环境写入失败。 | 明确使用 UTF-8。 |
| P2 | API Recon 用 URL basename 保存 JS，Windows 非法字符会使下载失败，不同 URL 的同名文件会互相覆盖。 | 使用可移植文件名与 URL 摘要区分每个脚本。 |
| P2 | Windows 工具生成带 BOM 的 JSON 时，运行时 Skill 直接 JSON.parse 会失败。 | 配置读取去掉 UTF-8 BOM，并以真实浏览器执行验证。 |
| P2 | 字典在 Linux 导出为 `CON.txt`、`LPT1.txt` 等名称后，Windows 无法正常解压。 | 对保留设备名称与特殊字符统一编码，覆盖分类和字典名。 |
| P2 | 用户仅修改内置 MCP 环境变量后，平台管理的绝对命令路径不再随安装位置更新。 | 仅匹配上次平台管理的命令与参数时更新路径，保留用户 env、开关、授权及自定义命令。真实数据库验证 Linux → Windows 路径变更。 |
| P2 | Windows PowerShell 可能选择 npm 的 `.ps1` 启动文件而被执行策略阻止。 | 内置 CLI Skill 明确 Windows 使用 `.cmd`；冒烟测试通过 PATH 调用实际 CLI。 |

此外，浏览器依赖原先在构建机器架构安装后复制到目标镜像；当前依赖并未复现架构错误，但未来引入平台可选包会有风险。已改为在目标架构安装，与后端原生依赖保持一致。

## 本地验证结果

- Python 部署、发布、更新、Skill 测试：27 项通过。
- Node 本地部署测试：21 项通过；后端定向测试：7 项通过、1 项 Windows 专用测试跳过。
- 真实 PostgreSQL 的初始配置与内置数据回归：15 项通过，含环境变量保留和跨系统 MCP 路径变更。
- 后端类型检查通过；actionlint 校验工作流。
- macOS ARM64：实际生成并解压源码包，在中文和空格路径完成后端构建、前端静态构建；本机验证复用已有项目依赖，CI 从包内锁文件独立安装。
- 源码运行环境：两个 MCP 的导航/点击、Playwright CLI 的 PATH 启动、API Recon 的实际脚本、带 BOM 配置、重启复用依赖均通过。
- Linux ARM64：构建测试镜像；断网后两个 MCP、两项 Skill 可运行；9 本/8,956 条字典正确导入，修改与删除在重建后保留；PTY、健康检查、平滑停止、数据库故障联动、外部数据库与独立 Skill 卷验证通过。
- Linux ARM64：真实 Compose 离线镜像部署、健康检查及重复部署通过，测试项目与数据卷随后清理。

## 验证边界与部署要求

本次没有在本机执行 Windows、Linux x64 和 macOS x64 原生运行验证；已将六平台 runner 检查作为发布前置条件，需以推送后的实际 Actions 结果确认。这些修改尚未发布到远程仓库或镜像仓库。

源码部署仍需目标机器具备操作系统依赖：Windows 的原生 Bash 需要 Git for Windows；Linux 的 node-pty 构建需要 make/C++ 编译器，Chromium 需要系统共享库；数据库由本地部署用户提供。Alpine 应使用发行版的 Node.js/npm/Chromium，官方 Linux Node 下载包使用 glibc。完整说明见 [平台兼容性](../platform-compatibility.md)。

默认 Skill 首次复制后属于用户资源，发布模板的修复不会强行覆盖已有编辑或恢复删除。已有安装若使用旧模板，需要管理员核对后更新对应 Skill。
