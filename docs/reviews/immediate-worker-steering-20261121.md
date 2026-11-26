# Worker 立即纠偏（2026-11-21）

原流程调用 Pi `session.steer()` 后只排队，必须等当前回合全部工具执行完。现在先经过 Pi 原生输入校验与扩展处理，确认消息入队后立即调用 `session.abort()`，向当前模型请求和工具发出取消信号。确认调用退出、原生回执保存后，在同一会话消费全部待处理纠偏并继续执行。

用户直接给 Worker 发消息、Main Agent 和 Planner 的 `steer_work` 共用该路径。API 保留 `queued` / `handled` 兼容状态：queued 表示已接收并请求中断，不宣称模型已经理解或完成纠偏。审计增加 `delivery: immediate`，页面提示同步更新。

纠偏取消不会被上层误认为 Worker 最终退出，不重置回合数、执行计时、预算、工具失败计数或会话 ID。取消人工输入只结束当前问题，后续问题仍可正常处理。暂停、停止、收尾、完成和预算限制仍优先；已经完成的操作不自动重放，结果不确定的操作仍受既有恢复保护。

第三方工具不响应取消信号时，会等待实际退出后再发起下一请求，避免旧操作与纠偏后的操作并发。已经发生的外部副作用不能通过取消撤销。

## 验证

- 服务端定向回归：35 项通过、1 项跳过（依赖独立 PostgreSQL 的既有 Worker 恢复测试未配置测试库）。
- 最终纠偏专项：20 项通过，包括本地真实 HTTP/SSE 流中断、可取消工具中断、未开始的串行工具跳过、原生输入扩展、连续纠偏合并、外部停止优先、回合预算、完成/收尾拒绝以及人工输入取消后再次提问。
- HTTP/SSE 测试使用本地模型协议夹具，没有发起付费模型请求。
- 前后端生产构建和 TypeScript 检查通过。
- 1440px 与 390px 浏览器回归通过：错误回执、草稿保留、立即纠偏提示、扩展处理、长度限制、只读状态。
- `git diff --check` 通过。

核心测试：`apps/server/src/pi/worker-steering.test.ts`、`apps/server/src/engine/worker-steering.test.ts`。界面测试：`web/tests/worker-steering.mjs`。

## 本地部署

确认无活动 Agent runtime 后，已将 8787 后端切换到 `dist-immediate-steering`、3000 前端切换到 `.next-immediate-steering`。保持原数据目录、关闭代理和 `SERIES_DISABLE_SCHEDULER=1`。入口为 `http://127.0.0.1:8787`。测试临时前端 3012 已关闭。
