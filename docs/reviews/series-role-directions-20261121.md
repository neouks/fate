# Series 三角色派单与执行方向适配

## 撤回范围

按用户更正，撤回上一轮基于 PI subagent 示例新增的规则、配置迁移、测试文件、验证脚本修改、报告及 `dist-pi-delegation-20261121` 构建。`intent-granularity.ts` 和 `direction-reasoning.ts` 恢复到该轮之前；共享文件仅撤回对应片段，保留其他任务修改。

先前已经完成的 Series 增量写回改动保留。只读核对确认，生产库没有 `pi_delegation_guidance_v1` 标记，运行中的构建也没有该迁移，因此不需要回退生产配置。

## 参考来源及适配

固定参考 [neouks/series 提交 f513d435](https://github.com/neouks/series/tree/f513d435b2f7e5a0e0bc9c0c07d560b2d1d31972)：

| 角色与源码 | 原规则 | 本平台适配 |
| --- | --- | --- |
| [Planner](https://github.com/neouks/series/blob/f513d435b2f7e5a0e0bc9c0c07d560b2d1d31972/agent/planner.go#L166) | 克制指避免重复，不是默认少派；保持 2–3 条不同机理路线，一次最多四个新方向；串行链等前置结果。 | 保留上述倾向及批量 intents 接口，不设路线配额，不为槽位凑单；与当前意图粒度、授权和证据规则结合。 |
| [Planner 历史判断](https://github.com/neouks/series/blob/f513d435b2f7e5a0e0bc9c0c07d560b2d1d31972/agent/planner.go#L190) | done 不等于死路；exhausted/blocked 先读实际进度，预算中断接续、外部故障恢复可重派、反复受阻换方法。 | 显式说明单次失败不能否定整条路线；通过当前 context_get 的 node:ID/output 读取结果，复用已完成部分。 |
| [Worker](https://github.com/neouks/series/blob/f513d435b2f7e5a0e0bc9c0c07d560b2d1d31972/agent/worker.go#L303) | 首次过滤、404、无回显不代表探透；走完本意图内合理手段后再下结论；不扩展意图、不空转；范围外线索写 fact.summary。 | 用实际返回选择有依据的编码、方法、参数、路径或读取方式；成功充分即结束；保留 scope/evidence 与现有 follow_up，及时写回增量。 |
| [Main](https://github.com/neouks/series/blob/f513d435b2f7e5a0e0bc9c0c07d560b2d1d31972/agent/mainagent.go#L90) | 主 Agent 观察与操舵；方向偏好用 add_hint，明确立即测试用 add_intent，运行中纠偏先读 output；目标与约束分别保存。 | 按已绑定工具处理；多条明确且独立的用户工作同批提交；采用当前 kill_work/steer_work 和回执，不复制上游旧 cancel_intent、自动恢复或不打断语义。 |

这是对 Series 三角色提示的业务适配。平台仍使用 PI 执行循环，本次没有更换运行时、增加工具或修改调度机制。Main 的批量派单沿用平台已有接口；不宣称上游 Main 原文逐字规定了批量派单。

## 配置兼容

新增启动迁移 `series_role_directions_v1`。仅替换已知旧 Worker/Planner 内置片段，并为匹配的 Main 模板加入观察操舵规则；追加提示版本，保留自定义文字与历史。运行时对旧选中模板进行相同的已知片段规范化，收尾模式不注入继续派单或执行的策略。

## 验证

- 提示组合、旧选中版本、自定义文本、收尾覆盖测试通过。
- 临时 PostgreSQL 中 10 项相关迁移/集成测试通过，包含增量写回回归；临时库用后删除。
- TypeScript 类型检查与 `dist-series-roles-20261121` 独立构建通过。
- 真实模型使用已配置的 deepseek-flash，在隔离数据库、合成样本、真实领域工具上验证，不启动针对现有任务的执行器：Planner 和 Main 各一次 add_intent 提交两条独立方向；Worker structured 失败后改用 text，取得样本值并保存事实。
- 扩展能力不足场景：Worker 正确保留归档存在、正文未读取的线索；Planner 根据不同的条目读取方法接续，未误判目标达成。但严格“零工具错误”断言未全通过：首轮 Planner 使用 intent:ID 后自行纠正为 node:ID；补充当前引用示例后的复测中，Worker 又出现 observed 字段拼写错误并自行纠正后成功保存。未放宽工具 Schema 或修改断言掩盖错误；这类模型参数稳定性限制仍需与语义决策结果区分。

另以已保存的负面观察与正向线索，独立验证修订后的 Planner 读取与接续链路：context_get 后一次 add_intent 派发归档读取意图，零工具错误，目标保持未完成。

结果保存在 `docs/reviews/evidence/series-roles-20261121/`。旧 PI 方案的模型验证结果未作为本次 Series 版本的通过证据。

本轮未重启后端或变更现有任务。新提示需部署本次后端构建并执行启动迁移后生效；无前端改动。
