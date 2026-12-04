# Fate 跨平台 Mock 界面预览

解压后，用预置的模拟数据查看 Fate 仪表盘、任务列表和设置页面。预览只需 Node.js 22 或更新版本。压缩包包含静态界面和本机静态文件服务，使用浏览器内置的 Mock 数据。

| 系统 | 启动 |
| --- | --- |
| Windows | 双击 `start.cmd` |
| macOS | 双击 `start.command`，或在终端运行 `sh start.sh` |
| Linux | 在终端运行 `sh start.sh` |

默认打开 <http://127.0.0.1:8789/dashboard/>。在终端按 Ctrl+C 停止预览。需要换端口或关闭自动打开浏览器时，将 `preview.config.example.json` 复制为 `preview.config.json` 后编辑。服务器固定监听本机回环地址。

在 Fate 源码仓库中，也可直接用 npm 构建和运行预览，无需 Python：

```sh
npm run preview:mock                    # 自动安装依赖并编译，启动时输入端口
npm run build:mock                      # 只编译，输出 artifacts/mock-preview/site
npm run start:mock -- --port 8090       # 运行已有编译结果
```

需要 Node.js 22.19+ 和 npm；首次安装依赖需联网。非交互运行默认使用 8789 端口。

## 重新构建

构建需要 Fate 源码、Node.js 22 或更新版本、npm 和 Python 3.10 或更新版本。构建脚本读取源码的 Web 目录，启用 Next.js Mock 模式，导出静态文件并写入 ZIP。首次构建需能下载前端依赖。

macOS 和 Linux 从本 ZIP 解压目录执行：

```sh
python3 build.py --source /path/to/fate
```

Windows 在 PowerShell 中执行：

```powershell
py -3 .\build.py --source C:\path\to\fate
```

默认产物为当前目录下的 `fate-mock-preview.zip`。使用 `--output /path/to/preview.zip` 指定其他路径。
