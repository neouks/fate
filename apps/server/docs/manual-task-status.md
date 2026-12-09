# 任务完成后交互与人工状态修改

已完成任务仍可使用主 Agent 对话、查询资料和生成报告。普通对话不恢复任务调度。
主 Agent 通过 `add_intent` / `dispatch_intents` 明确下发工作时，宿主将终态任务重新准入，并切换为手工模式：

- 保留旧目标、事实、发现及验收证明；已满足的 AND / OR 条件不会截断新意图。
- 清除旧意图的待执行授权、过期恢复命令，只执行本次明确下发的工作。
- 重置结束时间和本轮任务超时计时，遵守任务并发限制与排队规则。
- 上一轮执行尚未退出时返回 409，避免与完成清理争抢执行器。
- 手工模式不自动补派 Planner 意图，也不按旧目标自动结束；用户可再次修改任务状态，或切回托管。

详情顶部状态菜单调用 `PATCH /api/tasks/:id/status`，请求体为 `{ "status": "done" }`。
允许值：`running`、`paused`、`needs_attention`、`done`、`failed`、`timeout`。
排队、停止确认中等派生状态由宿主维护，不能手工伪造。

人工标记完成直接生效：先在事务中持久化 `done` 和 `manual_completed`、撤销排队及待恢复请求，再异步停止当前执行器。未验收目标、没有报告、运行中的租约或停止尚未完成均不阻止此操作。已删除、归档或不存在的任务仍遵守接口访问约束。
人工完成不会把未验证目标改为达成，也不会创建 finding。目标、证据或 AND / OR 规则变化不会撤销人工完成。重新运行时清除此标记。
其他非运行状态仍先停止执行，再核对执行租约；远端尚未退出时返回 409。
自动完成按 AND / OR 及有效证据判断：`prove_goal` 关联已有事实或发现，不需要独立目标达成报告。历史报告保留。

回归验证（独立 PostgreSQL schema，结束后删除）：

```sh
FATE_TEST_DB=1 node --import tsx --test src/engine/task-status.test.ts src/agent/paused-task-sessions.test.ts src/engine/main-chat-steering.test.ts
```

UI 使用隔离 API 回执验证六个状态选项、当前状态禁用、确认提交、键盘选择、焦点恢复和窄屏定位。
