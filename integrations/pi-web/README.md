# pi-web 集成

FATE 的 `/chat` 嵌入 pi-web，后端以 `/pi-web/` 同源代理接入。PI 的模型、工具、扩展和 JSONL 会话管理保持上游行为，不接入 FATE Agent 配置或任务执行链。

## 构建

固定版本：`@agegr/pi-web` 0.20.0，PI SDK 1.7.0，源码提交 `ef517d7c86c6f2fbc66a901d6ff2f2215f905116`，MIT 许可见 LICENSE。

执行 `pnpm --dir apps/server build`（包含自动构建），或单独执行 `node integrations/pi-web/build.mjs`。需要 Node.js >=22.19、npm，以及首次下载时访问 GitHub/npm 的网络。下载支持 HTTP_PROXY/HTTPS_PROXY/NO_PROXY。

构建器校验源码归档 SHA256，按上游 package-lock 安装依赖，并将产物放入 `apps/server/pi-web`。缓存位于 `.cache/pi-web`；两者均不提交 Git。源码或适配脚本变化时自动重建；下载/构建失败保留上一份成功产物。

`mount.mjs` 仅适配部署路径、PWA 作用域及登录入口：

- Next basePath、浏览器 API/资源 URL、跳转和下载路径统一为 `/pi-web`。
- PI 会话数据不经过 FATE 数据库，模型提示词与工具 schema 不作修改。
- pi-web 子进程仅监听随机回环端口，以随机密码保护；FATE 代理在服务器内部登录，不向浏览器暴露密码或私有 Cookie。
- 公开路径要求 FATE JWT，拒绝跨站访问；SSE 在登录到期时断开。
- Service Worker 作用域限制到 `/pi-web/`，不会接管 FATE 其他页面。

升级版本时同时更新提交、归档摘要和版本号，检查适配断言，并重新验证路由、SSE、历史管理和实际模型调用。

## 运行与历史

打开 `/chat` 时自动启动配套服务，随 FATE 关闭；不会接管或关闭单独运行的 30141 服务。配置默认使用服务用户的 `~/.pi/agent`，也可设置 `PI_CODING_AGENT_DIR`。通过 pi-web 选择工作目录、新建/恢复/重命名/搜索/分支/导出会话。

使用相同 PI 配置目录即可看到已有 PI CLI JSONL 历史；请避免多个 PI 进程同时写入同一会话。旧 FATE 独立对话数据库记录不自动迁移为 PI 历史。Mock 页面仅展示提示，不启动本地 PI。开发时优先从 FATE 端口访问 `/chat`；如直接访问 Next 开发端口，须将后端的 `SERIES_FRONTEND_URL` 与该来源保持一致，前端通过 `AUTOPENTEST_API` 指向 FATE。

本地与 Docker 打包流程均携带 pi-web；目标架构安装其原生依赖，不能复制另一架构的 node_modules。Docker 应设置 `PI_CODING_AGENT_DIR=/app/data/pi-agent` 并持久化 `/app/data`，或挂载已有 PI 目录。模型服务商凭据仍在 PI 内配置。反向代理须保留 Host、转发 `/pi-web/`，并关闭 SSE 缓冲。
