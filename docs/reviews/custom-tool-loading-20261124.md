# 自定义工具加载检查（2026-11-24）

检查对象为当前工作区与本机 8787 发布版本。本次只调查，没有修改加载逻辑或线上工具配置。

## 结论与加载链路

`command`、`script`、`http` 已接入 PI 的工具注册、发现、参数声明和执行链路；`shell` 配置没有进入当前运行时。不能将设置页保存成功或“测试运行”成功视为模型已能使用该工具。

1. 自定义工具 CRUD 保存到 `tools`。`boundCustomTools()` 只保留启用、绑定当前角色、非系统、非 builtin、非 shell 且不与系统工具重名的行。
2. `customWorkerTools()` 注册 `key`、完整 `description`、JSON Schema 和执行函数；空 Schema 回退为一个可选字符串参数 `args`。执行配置保存在函数闭包中。
3. 各角色及对话通过 `executionTools()` 收集定义；`prepareToolLoading()` 再应用会话授权集合和角色加载配置。
4. 按需工具的名称进入系统提示的 `<tool_loading>`。首次模型请求不附带其完整工具声明；`tool_search` 可按完整名、关键词或目录发现它们。候选摘要取描述首行，最多 60 个字符；加载后完整描述和参数进入下一轮模型声明。
5. command 经模板参数替换后调用 Bash；script 通过 Python 接收 stdin JSON；http 执行 HTTP 请求并保存流量。闲置的按需工具会退出声明，可再次精确搜索加载。
6. 新增、描述及执行配置的更改需要重新装配 Runner；正在运行的定义不会自动重建。绑定/启用检查在发现与调用时再次执行。

## 已确认的问题

### Shell 声明未接入

`apps/server/src/tools/custom.ts:21` 明确排除 `kind='shell'`。全源码检索未发现将 shell 的描述、目录或用法帮助追加到 Bash 描述的消费者，`usageHelp` 仅在存储层映射。前端 `web/src/app/(main)/system/tools/panel.tsx:740` 的对应说明不符合实际。

因此，新建 shell 声明不会使模型获得该工具的配置说明，也不能通过 `tool_search` 加载成独立工具。模型仍可能凭自身知识或用户提供的命令使用 Bash，但这不属于这条配置的加载功能。历史一次性 Artex 迁移仅将部分包含执行规格或参数的 shell 行改为 command/script/http，不解决此后新建 shell 声明的问题。

### 自定义 deferred 开关未参与装配

`customWorkerTools()` 不读取 `tool.deferred`；`toolLoadout()` 根据角色覆盖配置、全局直接加载设置和核心工具集合决定常驻/按需。隔离测试中切换工具行的 deferred，实际加载结果不变。

当前线上唯一自定义工具 `ct_test_shell_metadata` 实际类型为 command，启用且仅绑定 worker。保存的 `deferred=false`，角色预览却是 `worker: deferred`。因此它可供 Worker 搜索加载，但不是初始常驻工具，其他角色未获绑定。

### 删除不撤销已注册定义

`apps/server/src/agent/tool-registry.ts:54` 查询工具行，只有行存在且禁用/解绑时才拒绝。DELETE 后查不到行，校验通过；已有 Runner 继续持有旧执行函数。

隔离测试已复现：禁用 command 后绑定检查拒绝；删除后，同一 Runner 仍可精确发现并执行原来的本地 echo。新 Runner 不会装配已删除的行。

## 验证范围

- 运行现有 discovery、loading、loading preferences、declaration window 测试：34 项通过、0 失败、0 跳过。
- 使用临时 PostgreSQL 数据库，通过真实 CRUD 创建四类合成配置；调用真实自定义工具工厂、加载策略和 PI Runner，用 faux 模型响应验证模型请求中的声明及执行结果。
- command 使用本地 printf；script 使用 Python 读取 stdin；http 仅访问临时 127.0.0.1 HTTP 服务，并验证流量保存。
- 验证关键词搜索、完整名称搜索、完整描述与 Schema、角色绑定过滤、shell 排除、deferred 无效及删除后的缓存调用。
- 临时数据库、工作目录和 HTTP 服务均清理。未运行线上配置的扫描命令，未调用外部模型，未验证真实模型自主选择工具的成功率。
- 机器可读结果：`/Users/pphua/.local/share/fate/releases/custom-tool-description-20261124/verification/custom-loading-audit.json`。

建议先修复 shell 声明与 UI 的不一致，再统一 deferred 配置来源，并补全删除工具后的会话撤销检查。
