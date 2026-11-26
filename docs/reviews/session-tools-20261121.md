# 会话工具面板适配

原工具预设来自 PI 通用界面。`full` 仅保留七个内置文件/命令工具，而且会清空 MCP、扩展、Skill 与平台工具，不适合作为本平台的工具切换入口。

已将其替换为只读工具面板，复用 Button、Popover、Badge、ScrollArea、Skeleton、Empty 和 Alert。主 Agent、Planner、Worker 与独立会话共用入口。面板打开时每三秒读取一次快照，关闭后停止轮询，支持手动刷新和手机端“更多控件”。

后端通过已授权的会话定位读取 `runtime_role_configs.effective.active_tools`，按任务、角色、主会话段、Worker 意图或独立会话隔离。不会把角色授权名单当作实际加载结果。已声明工具和未声明的按需工具分别展示，区分尚未运行、正在运行和最近一次运行；缺失记录与明确的空工具数组也分开处理。新运行记录保存观察时间，手动压缩运行单独标记，避免覆盖 Agent 工具快照。

移除旧预设裁剪执行器配置的逻辑；旧保存值不再生效，对旧客户端提交非 configured 预设返回 400。数据库字段保留兼容，工具权限继续由平台角色绑定与运行时授权检查控制。

验证结果：

- 后端 TypeScript 生产编译、前端 Next.js 生产构建（23 路由）、修改组件 Biome 检查、git diff --check 通过。
- 会话偏好、工具快照与会话模型隔离测试共 11 项通过。
- 真实任务 4902 API 与数据库逐项比对通过：main:0 为 10 个、main:1 为 9 个、plan 为 18 个、intent:39304 为 19 个已加载工具；非法会话和不存在的 Worker 返回 400/404。
- 在 8787 实际浏览器验证主 Agent、Planner、Worker 弹层与刷新、Escape 退出、390px 手机嵌套弹层布局。
- 本轮未发起模型请求。任务保持暂停，后端调度器保持禁用。

部署：后端 `dist-session-tools-20261121`，前端 `.next-session-tools`，统一入口 http://127.0.0.1:8787。

证据：`evidence/session-tools-20261121/live-api.json`、`main.jpg`、`planner.jpg`、`worker.jpg`、`worker-mobile.jpg`。只读核对脚本：`apps/server/scripts/verify-session-tools-live.mts`。
