# 先上报目标达成发现，再完成任务

旧流程只要求 `prove_goal` 引用已确认 fact/finding；证据校验通过即标记 met，完成 AND / OR 条件后宿主立即收尾。因此可能存在有证明却没有面向用户的 finding 和执行过程的任务。

新流程保持一个验收工具，避免两次独立工具调用之间先完成、后写报告的竞态：

1. Planner 或主 Agent 读取现有证据及相关执行记录。
2. 调用 `prove_goal`，提交 `goal_id`、`evidence_node_id` 和必填 `completion_report`。
3. 宿主验证各步骤的证据归属、状态与版本，保存该目标独立的 finding、结构化过程、Markdown 报告及完整源证据文本。同任务来源漏洞绑定的流量一并关联。
4. 在同一事务中保存证明、标记 met。任一步失败全部回滚。
5. 宿主收到含 `completion_finding_id` 的成功回执后，按 AND / OR 规则决定是否完成任务。

`completion_report` 的字段：

```json
{
  "summary": "目标达成结论",
  "steps": [{
    "action": "实际执行的方法、入口及条件",
    "observation": "实际观察到的结果及其证明作用",
    "evidence_node_ids": [123]
  }],
  "result": "对照目标说明结果；量化目标给出实测值",
  "limitations": "已测范围、未覆盖部分与结论边界"
}
```

每个目标对应一个正式 findings 记录，类别为“目标达成”、级别为“信息”。它不冒充漏洞，不要求人为填写漏洞严重程度。重复提交复用原记录；同样内容不重写，证据变更后更新该记录。原漏洞及事实均保留。目标达成记录不能递归充当新的原始证明。

数据库完成约束校验报告、报告对应的证据版本、源证据指纹和授权。报告删除、被改成其他内容、变为误报、证据变化或来源关系撤销后，证明失效。目标显示为未完成；已完成任务显示为待处理，不自动恢复扫描。人工“完成”也不能绕过；无报告的历史完成任务会显示待处理，需在主对话整理已有材料并重新调用 `prove_goal`。迁移不会编造历史过程或自动进行目标测试。

覆盖率验收排除目标达成报告自身的证据指纹，避免报告落盘反过来使其覆盖率证明失效。完整正文仅存储在 finding 详情中，常规 Planner 上下文保持有界摘要。

回归测试：

```sh
FATE_TEST_DB=1 node --import tsx --test src/db/goal-completion.test.ts src/engine/task-status.test.ts
```

真实模型验收脚本为 `scripts/verify-goal-completion-live.mts`：使用独立 schema 和合成报文，通过生产 AgentRunner 调用 `context_get`、`prove_goal`，检查报告与目标状态，最后清理测试数据。不会访问测试目标。
