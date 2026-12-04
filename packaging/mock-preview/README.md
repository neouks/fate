# Fate 跨平台 Mock 界面预览

解压后，用预置的模拟数据查看 Fate 仪表盘、任务列表和设置页面。压缩包包含静态界面和本机静态文件服务，使用浏览器内置的 Mock 数据。首次启动时，如果没有 Node.js 22.19+，脚本会下载并校验固定版本，保存在解压目录的 `.runtime` 下。Windows 使用系统 PowerShell，macOS / Linux 使用系统 shell、curl 和 tar。

| 系统 | 启动 |
| --- | --- |
| Windows | 双击 `start.cmd` |
| macOS | 双击 `start.command`，或在终端运行 `sh start.sh` |
| Linux | 在终端运行 `sh start.sh` |

默认打开 <http://127.0.0.1:8789/dashboard/>。在终端按 Ctrl+C 停止预览。需要换端口或关闭自动打开浏览器时，将 `preview.config.example.json` 复制为 `preview.config.json` 后编辑。服务器固定监听本机回环地址。

在 Fate 源码仓库中，运行 `packaging/mock-preview/start.cmd`（Windows）或 `sh packaging/mock-preview/start.sh`（macOS / Linux），即可自动准备 Node.js、安装前端依赖、编译并启动。Node.js 缓存保存在 `artifacts/mock-preview/runtime`，编译产物位于 `artifacts/mock-preview/site`。

已有 Node.js 和 npm 时，可使用：

```sh
npm run preview:mock
npm run build:mock
npm run start:mock -- --port 8090
```

首次安装需要联网。Node.js 安装包依次尝试阿里云、腾讯云、华为云、npmmirror 和中科大镜像。npm 依赖依次尝试 npmmirror、腾讯云、华为云和阿里云。各国内源失败后尝试官方源。可设置 `FATE_NODE_MIRROR`（Node.js 下载目录的基地址）和 `FATE_NPM_REGISTRY`（npm 注册表）。非交互运行默认使用 8789 端口。

下载 Node.js 时，终端会显示已下载大小和速度。下载源提供文件总大小时，也会显示百分比。npm 安装会显示包请求，安装和编译期间每 10 秒提示已等待时长。

## 重新构建

生成 ZIP 需要 Fate 源码和 Python 3.10+。构建脚本会复用源码仓库的 Mock 构建流程。

macOS 和 Linux 从本 ZIP 解压目录执行：

```sh
python3 build.py --source /path/to/fate
```

Windows 在 PowerShell 中执行：

```powershell
py -3 .\build.py --source C:\path\to\fate
```

默认产物为当前目录下的 `fate-mock-preview.zip`。使用 `--output /path/to/preview.zip` 指定其他路径。
