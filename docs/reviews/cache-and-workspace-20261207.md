# 缓存上下文与任务工作区改造

代码接入生产 Runner、Planner、模型适配器和文件 API；没有启动或恢复任务 #26，没有更改其历史操作记录。

## 请求与状态

- 布局版本为 `stable-prefix-v8`。Series 兼容说明不再向 system 注入 cwd；静态角色规则与工具声明在前，共享任务材料随后，意图和工作目录在共享材料之后，历史和本轮更新保持追加。
- Planner 将宿主状态构造成结构化对象。第一次发送 snapshot；小变化发送带 `base`、`version` 的 RFC 6902 delta。删除、空提示和空列表均有明确含义。变更太大时发送新的完整基线。
- 基线必须在当前 PI 可见投影中存在。恢复时可以沿用完整链；压缩移走基线后，即便保留了 delta，也会重新补基线。
- 摘要输入仅保留最后一份宿主状态，并从宿主元数据还原完整内容。自动、手动压缩均使用该投影，原会话历史不修改。
- 保留 PI 原生压缩切点、工具调用配对、窗口边界和已有的缓存成本判断。先减少全量快照引起的增长，没有盲目扩大工作集或关闭压缩。
- 授权检查及操作约束的实时重验证不变。工具顺序仍持久化，新声明追加，撤销立即生效；不逐轮轮换 Top-K 工具。

## 输出预算

普通请求默认输出预算 8192，检测出的模型能力只作为上界，不再把 393216 直接用作默认预算。显式请求预算可以小于默认值；摘要可以申请较大预算，但仍受用户配置和检测能力约束。Anthropic 显式 thinking 的预算同步约束在最终输出上限内，避免修改上限后产生无效请求。配置页说明同步更新。

## 文件布局

新任务使用以下结构；每个角色和 Worker 有独立 cwd：

```text
tasks/<task-id>/
  .fate-workspace.json
  workspaces/
    planner/{scripts,outputs,tmp}/
    main/{scripts,outputs,tmp}/
    goals/<phase>/{scripts,outputs,tmp}/
    workers/<intent-id>/{scripts,outputs,tmp}/
```

`scripts` 保存脚本，`outputs` 保存应保留的结果，`tmp` 保存可清理中间文件。临时清理只遍历指定临时目录，不扫描或删除 outputs/scripts。平台已有的执行器忙碌检查、未完成意图保护和清理预览仍生效。

已有非空任务工作区登记为布局 1，继续使用原 task cwd、`i<intent-id>` 和 goals 路径，不自动移动文件。这样保留会话中的绝对路径、证据引用及已归档任务的恢复语义。新布局的浏览、意图筛选、权限检查、文件变更记录和归档恢复均已接入。

会话仍由原生会话存储管理；附件、数据库事实、LLM 录制、工具原文和流量证据继续使用各自的已有存储，不复制进多个 Worker 目录。工作文件不能替代已发布事实或证据。布局标记为内部文件，不通过任务文件 API 暴露。

## 验证证据与边界

任务 #26 的 133 个 Planner 请求中有 1306 次快照出现。离线对同一状态信息做增量投影，状态部分从 17,842,265 UTF-8 字节减少至 6,065,273 字节，减少 **66.01%**。这只是历史请求体积对照，不能推断实际 token、费用或命中率同比下降。

官方 DeepSeek profile 2 通过真实 PI 模型适配器完成三轮合成状态检查：完整基线、增量修改和提示撤回、清空历史后补全基线。三轮均返回正确 JSON，无截断；输入共 1037 token，其中缓存读取 256，输出 36。该短测试包含两次基线，只用于验证状态语义和请求录制，不是全任务 96% 缓存验收。

本地证据（按仓库规则不入 Git）：

- `docs/reviews/evidence/cache-layout-20261207/recorded-projection.json`
- `docs/reviews/evidence/cache-layout-20261207/live-semantics.json`（含合成请求、原始响应及用量）

可复现入口：

```sh
# apps/server 下执行；只读历史录制，不调用模型。
FATE_CONFIG=/absolute/path/config.json ./node_modules/.bin/tsx scripts/review-cache-layout.mts 26
# 显式选择配置；此命令实际调用模型并产生费用，仅使用合成状态，无工具调用。
FATE_CONFIG=/absolute/path/config.json ./node_modules/.bin/tsx scripts/verify-boundary-live.mts 2
```

单元和集成测试共 73 项：68 项通过、0 项失败、5 项跳过（4 项需要独立测试数据库，1 项仅 Windows）。覆盖状态增量/撤回/恢复、压缩状态还原、生产 Runner 最终 HTTP 前缀、共享 system、工具声明顺序、最终 HTTP 输出预算、目录权限和临时清理、文件变更归属、压缩归档恢复，以及此前 bash 超时修复。前后端类型检查及 `git diff --check` 通过。

本次交付为源码和验证证据，未部署运行服务。部署会改变 system 和布局版本，现有会话首次请求可能重建缓存；后续完整任务仍需按全部物理请求（含冷启动、压缩、失败重试）验收加权命中率 ≥96%，不能用续轮或本地字节下降替代。
