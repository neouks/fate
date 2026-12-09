# 使用已有证据证明目标

Planner 或主 Agent 读取已有事实、发现及相关执行记录，调用 `prove_goal(goal_id, evidence_node_id, note?)` 关联证据并标记目标达成。无需生成单独的目标达成 finding 或报告。

参考本机 series 仓库（`4bd1685b4aafab05f4f1f81a7195b2c67cfb33f3`）的 `agent/tools.go` 中 `proveGoal`：关联已有 fact/finding，通过 `proves` 边指向目标并标记 `met`。

Fate 保留证据归属、授权、真实观察与版本校验。自动完成仍按 AND 全部目标、OR 任一目标验收；覆盖度目标使用宿主实际覆盖记录。证据或目标变化后自动证明失效，不自动恢复测试。

用户手工标记任务完成直接生效，不受上述验收条件、报告或执行租约限制；未验证目标不会因此变为达成。已生成的历史报告保留，但不再是完成条件。

回归测试（独立数据库 schema）：

```sh
FATE_TEST_DB=1 node --import tsx --test src/db/goal-completion.test.ts src/engine/task-status.test.ts
```

`scripts/verify-goal-completion-live.mts` 可使用配置的模型验证 `context_get` → `prove_goal` 流程；仅使用合成证据，断言目标达成且未创建额外 finding。
