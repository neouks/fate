# Agent 资源授权统一管理

## 使用入口

系统设置 → 资源授权 → 选择 Agent → 工具 / MCP 服务 / Skill。
授权作用于该 Agent 的全部任务与会话，修改自动保存。工具、MCP、Skill 管理页维护资源定义、全局启停和文件，并链接到统一授权入口。Agent 编辑器不再另存一套 Skill 授权。

MCP 每个服务只有一个授权开关。开启后包括当前和后续发现的工具，无需先刷新空目录。已有单工具授权或排除项显示为“部分授权（旧配置）”，不会自动扩大权限；点击“授权整个服务”才清除排除项并转换。关闭开关撤销整个服务。

## 实现规则

- `mcp-access.ts` 统一解释整服务、指定工具、单工具排除和显式服务禁用；管理页、会话资源组装、运行时调用鉴权共同使用。每次业务调用重新读取授权，全局停用和撤销可拦截已有会话的后续调用。
- Skill 目录与 PI 原生加载器对齐。缺失、损坏和禁止模型自动调用的 Skill 明确显示状态，已失效的绑定仍可撤销。
- 工具、能力、MCP、Skill 通过同一个事务式批量接口更新。无效项目导致整批回滚，按 Agent 加锁，工具按固定顺序加锁，跨 Agent 操作不会覆盖其他 Agent 绑定。
- 旧 Skill 写接口委托统一逻辑；批量撤销保存 `enabled=false`，避免启动时内置 Skill 的默认绑定重新授予已撤销权限。
- 资源授权编辑失败后关闭旧快照的修改入口，重新读取后恢复，避免请求提交状态不明时继续操作过期数据。
- 授权新增工具、MCP 在下次执行或恢复时加载，Skill 在新会话中加载；撤销不强行终止已经发出的调用。

## 验证

在隔离 PostgreSQL schema、临时 Skill 目录和浏览器合成数据上验证，不修改真实授权，不连接 MCP 或调用模型。

后端：

```sh
cd apps/server
FATE_TEST_DB=1 node --import tsx --test src/agent/mcp-access.test.ts src/agent/resources.test.ts src/http/routes/agent-tool-access.test.ts src/http/routes/skills-mgmt.test.ts
```

数据库连接沿用 `FATE_CONFIG` 配置。测试自行创建并清理独立 schema。覆盖空目录授权、未来工具继承、旧配置与排除项、即时撤销、Agent/服务停用、Skill 撤销持久化、无效输入回滚、跨 Agent 并发修改、Skill 文件安全及 ZIP 导入回归。

前端检查：TypeScript、生产静态导出；桌面和 390px 窄屏；MCP 开关与旧配置转换、搜索筛选、Agent 下拉键盘操作、保存失败恢复、Skill 授权与说明弹窗、跨页面授权入口。生产构建使用隔离目录，避免覆盖正在运行的 8080 产物。
