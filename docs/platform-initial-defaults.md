# 平台初始化默认配置与字典文本编辑

## 初始化配置

默认值集中在 `apps/server/src/db/initial-defaults.ts`，以本次安装的 MCP、系统设置和 Skill 授权为模板：

- MCP：`playwright`、`chrome-devtools` 默认启用，使用 headless / isolated 启动参数；整服务绑定 `auto`、`goals`、`mainagent`、`pentest`、`planner`、`worker`。
- Skill：`api-recon`、`playwright-cli` 默认绑定 `auto`、`mainagent`、`pentest`、`planner`、`worker`。
- 系统：开启流量采集、Agent 流量绑定、Planner / Worker 操作约束注入和 LLM 录制；保留当前并发、Token 预算及原生上下文策略默认值。完整配置见 `INITIAL_SETTINGS`。
- 密钥、密码、模型凭据、本机绝对路径和运行记录不进入初始化模板。

初始化在创建内置 Agent 前识别新安装，以 `platform_initial_defaults_v1` 持久化状态。只有首次初始化执行默认配置，成功后标记 `done`。中断时可从 `pending` 恢复；设置和授权在同一事务中应用。已有平台标记 `existing`，不自动改写用户设置。重启不会重新创建已删除的 MCP，也不会恢复用户撤销的绑定。

## 字典文本编辑

字典详情使用连续文本编辑器，一行一个条目，支持行号、查找、Ctrl / Command + S 保存、TXT 导入导出及未保存草稿下载。保存时统一换行、忽略空行、合并重复行，保留有效条目的顺序及行内空格。

`GET /api/dictionaries/:id/content` 返回全文和版本指纹；`PUT` 必须携带读取时的 `version`。服务端锁定字典后核对版本，其他页面修改后返回 409，不覆盖新内容。旧的条目修改和导入接口使用同一把字典行锁。正常保存失败时保留编辑草稿。

全文编辑上限为 4 MiB、50,000 条，每条最多 2,048 字符。超过上限的存量字典按每页 1,000 行显示只读连续文本，保留导入导出，不允许用当前页覆盖整本字典。现有 `dictionary_lookup` 调用协议不变。

## 验证

在 `apps/server` 目录执行：

```sh
FATE_CONFIG=/path/to/config.json FATE_TEST_DB=1 node --import tsx --test \
  src/db/initial-defaults.test.ts \
  src/http/routes/dictionary-content.test.ts
```

测试使用随机独立 PostgreSQL schema，结束后删除，不修改现有平台数据。覆盖首次完整初始化、重启、已有安装、初始化事务中断恢复、授权撤销、全文顺序、旧接口版本冲突、并发保存、输入限制、大字典只读保护和 Agent 字典读取。
