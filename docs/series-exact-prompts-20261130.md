# 内置提示词与初始化

角色默认正文统一由 `apps/server/src/agent/prompts.ts` 的 `ROLE_PROMPTS` 提供。Worker 正文直接定义在该文件的 `WORKER_PROMPT`，Planner 使用 `planner-default-prompt.ts`，Reporter 使用当前报告正文。

首次安装调用 `seedBuiltinPrompts`：仅为没有选中模板且没有历史版本的角色保存一份默认正文，不写入历史迁移说明。重复启动保留用户选择、正文和收尾配置，不生成候选版本、不拼接旧策略、不自动替换已有提示词。已有配置通过 Agent 设置编辑或重置；提示词版本及回滚仍通过原有管理接口操作。

`fixtures/series-exact/upstream.json` 保留仍在使用的上游文本来源，`tool-adaptations.json` 记录当前工具接口适配。它们供默认文本和运行时工具说明读取，不负责升级或改写数据库中的提示词。Worker、Planner 和 Reporter 的现行正文不以该快照中的同名正文为默认值。

内置提示词版本按正文摘要计算，避免正文变化后仍显示旧迁移版本名称。实际请求还包含当前角色的宿主协议、工具声明和任务上下文。

初始化回归验证：

```sh
cd apps/server
FATE_TEST_DB=1 node --import tsx --test src/agent/prompt-initialization.test.ts
```
