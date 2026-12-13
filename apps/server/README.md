# Fate 服务端

Node.js 服务通过 PI SDK 执行模型会话和工具调用，通过 PostgreSQL 保存任务、配置及业务数据。

## 构建

在仓库根目录运行：

```sh
npx --yes pnpm@12.14.0 install --frozen-lockfile --filter @fate/server...
npm run typecheck --prefix apps/server
npm run build --prefix apps/server
```

生产部署使用根目录的 `fate.sh` / `fate.bat`，统一准备前端、MCP、Skill、配置及运行目录。独立开发可在配置数据库后运行 `npm run dev --prefix apps/server`。

后端构建先写入临时目录，完成版本、资源和交付内容校验后再替换目标目录。`FATE_BUILD_DIR` 可指定独立构建路径。

## 主要模块

| 目录 | 职责 |
| --- | --- |
| `http/` | HTTP、认证、消息流和管理接口 |
| `engine/` | 任务调度、执行池、暂停与恢复 |
| `agent/` | 角色、提示词和资源装配 |
| `pi/` | PI 会话、模型和工具适配 |
| `db/` | PostgreSQL 查询、迁移和默认数据 |
| `tools/` | 平台工具实现 |
| `egress/`、`evidence/` | 流量代理与证据存储 |
| `ssh/` | SSH 会话与终端 |

`src/agent/fixtures/` 是运行时提示词数据，不是测试夹具；数据库迁移和默认字典也是正式交付内容。许可证、锁文件及依赖补丁必须保留。
