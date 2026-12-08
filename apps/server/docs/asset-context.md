# 按资产读取上下文

事实与发现的实际归属继续使用 `exploration_anchors` / `findings.asset_ids`。写回时 `asset_ids` 可选，模型应填写实际涉及的资产；新资产先登记。没有显式归属但有来源意图的旧记录，通过 `exploration_context_assets` 提供 `intent_context` 检索关联。此关联不写入实测锚点、不增加覆盖率、不宣称整个意图范围受影响。无法确定归属的记录保留未绑定状态。

## 资产层级范围

所有检索用的 `asset_id` 和 Planner/Worker 默认聚焦均采用同一规则，在分页前展开当前任务及有效直接来源任务中可见的下属资产：

- 主机（`root_domain`、`subdomain`、`ip`）：包含自身及同一主机的服务、接口。例如 `example.com` 可以查询仅绑定 `https://example.com/api/users` 的事实、发现和执行记录，包含该主机不同端口及 HTTP/HTTPS 的服务。
- HTTP 服务：包含自身及相同协议、主机、有效端口的接口。`https://example.com` 与 `https://example.com:443` 等价，不包含 HTTP 或 8443 端口。只有主机、端口的服务按这两个明确字段匹配，不猜测协议。
- 接口：保持该资产 ID 的精确范围，不反向扩展到服务或其他接口；流量按路径和 HTTP 方法筛选。`asset_get` 仍是按 ID 精确读取资产详情，不自动返回子资产。
- 不自动包含子域名、相似域名、同 IP 的其他域名或虚拟主机。应用等未定义层级的类型保留精确匹配。扩展不会修改实际归属、测试覆盖率或任务授权。

图谱、漏洞列表/详情、活动、操作回执、关系分页、历史上下文清单和 Planner 证据摘要均使用以上规则。流量使用相同的主机/服务边界匹配实际请求 URL，因此也可找到该主机尚未登记为接口资产的流量；无法关联资产的图节点仍需 `scope: "task"` 补查，不通过文本猜测归属。

完整下属 ID 集合仅用于内部筛选，不受 50 项展示上限影响；返回范围摘要最多列 50 个 ID，超限标记 `asset_ids_truncated` 并给出 `asset_count`。记录仍按原有分页和正文长度限制返回。图谱和关系游标绑定展开后的范围，新增/移除下属资产导致范围变化时要求重新查询，避免沿用旧游标漏读。

## 可选参数

| 入口 | 资产筛选 |
| --- | --- |
| `context_search` 的 graph、activity、operations、needs | 可选 `asset_id`；图和活动查询在分页前过滤；Worker 操作记录仍限自己的意图 |
| `graph_overview` | 可选 `asset_id`；限定事实、发现与历史意图摘要，全局目标、调度状态及待办仍保留 |
| `list_findings` | 可选 `asset_id`，保留原有漏洞和来源任务权限 |
| `traffic_search` | 可选 `asset_id`，按登记 URL/主机/端口及 endpoint 方法匹配实际流量；不按意图范围猜流量归属 |
| `asset_search` | 可选 `asset_id`；可与 DSL、类型取交集 |
| `asset_get` | 保留 `ids`，新增可选单资产 `asset_id`，两种选择互斥 |
| `context_get` | 可选批量 `asset_id`，每个 `items.asset_id` 可覆盖；校验引用或筛选关系页，续页保留参数 |
| `get_finding` | 可选 `asset_id` 校验漏洞关联，原 `finding_id` 用法不变 |

列表检索支持 `scope: "current_assets" | "task"`。未指定筛选时，Planner/Worker 优先当前资产；`asset_id` 显式切换资产，`scope: "task"` 扩展任务范围，包括未绑定记录。显式意图、来源任务、流量 query/finding_id、资产发现 DSL 保留其指定范围；需要交集时明确 `scope: "current_assets"`。资产发现无当前资产时仍可列出候选，避免初始任务无法开始。

`context_search(source="planner_session")` 的原始会话、附件和网络搜索没有可靠的结构化资产归属，不能用资产 ID 猜测分类；保留原查询和引用读取。已知跨资产依赖可直接用 `context_get(ref)` 读取，不强制添加资产参数。筛选不会扩大授权。

## 默认投递

- Worker 的启动摘要增加当前意图资产已有的事实、发现；保留显式上游和 contract.basis 跨资产依赖。
- Planner 每轮按本轮变化、运行及待执行意图确定有界资产集合，事实、发现、历史意图和收敛证据按此筛选。
- 非当前资产及未绑定资产的变化仍交付引用通知，保持事件确认和恢复语义，不预加载正文。新轮次切换资产时可检索旧记录。
- 读取窗口、条目数量、正文长度和原生会话压缩仍生效；资产筛选不清空历史会话。

返回 `context_assets` 区分 `explicit` 和 `intent_context`，摘要最多展示 8 项并标记截断。未命中、未展示、关联不明都不能用于证明不存在漏洞或从未测试。资产相关的摘要也不是完整证据，需要按引用核对 scope 和原始证据。

## 验证

`FATE_TEST_POSTGRES=1 node --import tsx --test src/db/asset-context.test.ts src/tools/traffic-search.test.ts`

测试创建随机隔离 schema 并清理，验证显式归属优先、旧记录兼容、分页前过滤、跨任务权限、跨资产读取、通知保留、图谱与证据摘要、操作记录和流量匹配，不执行目标探测。

层级回归覆盖主机到接口、服务协议和端口隔离、接口方法、IPv4/IPv6、相似域名与子域隔离、来源任务权限、引用与关系页、超过 50 个下属资产，以及资产范围变化后的游标失效。
