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

非运行状态先停止当前执行，再在事务中核对执行租约、更新状态与写入审计日志。
远端执行器尚未退出或任务被并发恢复时返回 409；任务保留暂停请求，等待确认后可重试。
删除和归档的任务不能通过此接口恢复。

人工标记完成使用 `tasks.manual_completed` 记录操作来源，不能绕过目标验收。
自动与人工完成均须满足 AND / OR 条件，且每个用于达成条件的目标已保存有效的独立目标达成 finding。
首次启动新版自动添加字段并更新状态投影及约束。缺少报告时返回 409，不停止正在推进的任务。
人工完成显示“人工标记完成；目标达成发现与证据已保存”。重新运行时清除此标记。

回归验证（独立 PostgreSQL schema，结束后删除）：

```sh
FATE_TEST_DB=1 node --import tsx --test src/engine/task-status.test.ts src/agent/paused-task-sessions.test.ts src/engine/main-chat-steering.test.ts
```

UI 使用隔离 API 回执验证六个状态选项、当前状态禁用、确认提交、键盘选择、焦点恢复和窄屏定位。
