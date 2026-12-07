# AI 对话使用与运行

聊天面板通过 Bun 代理调用 Java 用户接口，再由 Java 连接 Python 聊天进程；该进程可与 MQ 同容器。它不读取站内预测结果、不创建预测任务、不写业务数据，也不保存聊天历史。

## 配置与启停

| 配置 | 默认值 / 要求 |
|---|---|
| `F1AP_CHAT_ENABLED` | 默认关闭，严格为字符串 `true` 才启用聊天代理 |
| `F1AP_AUTH_ENABLED` | 独立认证开关，使用聊天还需启用认证 |
| `F1AP_API_BASE_URL` | 直接运行默认 `http://127.0.0.1:8080`；Compose 默认 `http://api:8080` |
| `F1AP_WEB_HOST` / `F1AP_WEB_PORT` | 直接运行默认 `127.0.0.1` / `3000` |
| `F1AP_ALLOWED_HOSTS` / `F1AP_PUBLIC_ORIGIN` | 按实际访问域名与来源配置，不为调试放宽到任意外部来源 |
| `F1AP_HCAPTCHA_LOGIN_SITEKEY` 等既有认证配置 | 沿用现有登录链路，需有效配置；只注入公开 sitekey，不向浏览器发送服务端秘密 |

Java 端需另外启用 `f1ap.auth.enabled`、`f1ap.chat.enabled` 并配置专用聊天令牌与 Python 基址。UI 代理不需要专用聊天令牌，不能将其或内部写令牌放入浏览器。首版 Python 须单实例、单进程，这是部署约束而非线上形态已核实。

先确认真实服务连接、模型调用的当次授权及运行配置。在本目录可直接启动：

```bash
bun server.ts
```

正常启动可能读取 `.env`；配置示例不是离线安全保证。变更进程环境后须重启；Compose 环境变更须重新创建容器。不要重复启动已有实例。停用入口先关闭 `F1AP_CHAT_ENABLED` 并重启 UI 服务，Java 同步关闭聊天开关并重启，不必立即停止 Agent。同容器形态若停止 Chat，supervisor 会同时停止 MQ，应按整体停止/重启 Agent 处理；仅手工独立运行时可单停 Python。前台进程可按 Ctrl-C 停止；在途取消尽力执行，可能已经发生费用。

Dockerfile 白名单 `COPY` 已包含 `chat-proxy.ts`、`chat-client.js`、`chat-ui.js`、`chat.css`；Compose 与 `.env.example` 已包含默认关闭的聊天开关。这里只核对文件配置，未执行 Docker 构建、Compose 启动或部署。`/healthz` 仅表示 UI 服务存活，不能证明聊天上游、认证或模型可用。

发布覆盖文件 `deploy/compose.release.yml` 同样透传 `F1AP_CHAT_ENABLED`，默认 `false`；认证开关仍独立配置。CI 已加入 `chat-ui.js` 浏览器构建步骤。后端本轮改造使用 API 仓库 `deploy/agent-chat.compose.yml` 叠加其基础模板，Agent 同容器运行 MQ 与 Chat，scheduler 独立，Java 经 `http://agent:8091` 访问，不由浏览器直连，不新增发布端口。联合健康仅检查本地 MQ 与 Chat 存活，不证明模型/Mongo 可用；同文件系统/UID 不是安全隔离。

同容器形态已在本轮部署中替换线上独立 Chat；本仓不保存发布与回滚记录。仓内基础服务名与线上不同，不可直接覆盖 live 配置；必须保留现有认证、OCI 挂载、MQ 卷和调度 runtime。切换先关闭或挡住入口，停止旧 Chat 且确认无在途后才启动新 Chat，验证双健康后开放；回滚同样禁止新旧两实例同时对外。同容器不能单独停止 Chat 并让 MQ 继续；停止或重启合并后的 Agent 同时影响预测 MQ 和聊天，须另获当次授权。

## 使用与生命周期

- 未登录点击入口先打开现有登录框；由聊天入口发起并成功登录后，自动打开面板、聚焦输入框。主动放弃登录不会打开面板。
- Enter 发送，Shift+Enter 换行；输入法组字期间不把 Enter 误作提交。Esc 在面板内关闭面板并将焦点还给入口。
- 关闭面板只隐藏视图，保留消息与未发送草稿，生成继续；重开可查看结果。
- 停止生成标记回复未完成，停止后不再追加增量；中断回复不回传为完成历史。
- 新对话、退出登录、`pagehide` 清空消息和草稿并尽力取消；退出前先发起取消，刷新后不恢复历史。
- 较旧完整问答对可能在浏览器组装请求或 Python 送入模型前被裁剪；界面提示截断，不承诺模型仍记得旧消息。

代理只接受两条公共 POST 路由 `stream` 与 `{request_id}/cancel`，校验 Host、Origin、请求形状与大小；只向 Java 转发用户 `Authorization`，不转发客户端身份头或内部凭据。代理总时限 140 秒，客户端总时限 150 秒，流不缓存、不自动重试；服务端还受 Python 120 秒和 Java 130 秒限制。超时与取消仅尽力停止，不承诺调用不计费。

基本 Markdown 通过构造 DOM 节点渲染，不解析原始 HTML、不创建图片元素，只允许安全 HTTP(S) 链接。正常聊天正文会作为可见 DOM 文本显示，不能声称“DOM 不含正文”。源码核对未发现把正文写入 DOM 属性、window 属性或 URL，或把令牌写入 DOM/URL 的路径；替身浏览器仅做合成标记与存储键抽查，不构成任意正文泄漏的全面检测。聊天内容不写浏览器持久存储；既有认证的 `sessionStorage` 键不属于聊天历史。

## 离线验证

离线执行必须禁用 `.env` 读取；不要使用会访问 Nacos 的 `start.ts`。本地测试文件存在时，在本目录可运行以下定向入口（本次文档核对未重跑）：

```bash
bun --no-env-file test chat-client.test.js chat-proxy.test.ts
bun --no-env-file test auth-proxy.test.ts admin-proxy.test.ts auth-client.test.js hcaptcha.test.js
```

现有 focused 证据为 32 项聊天测试加 34 项原功能回归，共 66 项。新增测试按现有忽略策略仅保留本地，不随干净克隆分发；缺文件或零测试不等于通过。

界面检查使用 Chrome 158 headless CDP、本机 `127.0.0.1:3999`、内存替身上游和 hCaptcha 拦截，不连接真实服务。覆盖桌面与手机 `390×844`、登录联动、流式、停止/重开、消息与草稿清空、安全 Markdown 和无聊天持久化。原始测试/构建日志为工作区 `docs/chat-evidence/ui-tests-final.log`，浏览器证据为 `ui-cdp-run.log`；`ui-check.ts` 提供完整非敏感复现 harness，迁入证据目录后仅做静态打包，未重新执行原浏览器流程。另有 `ui-check-user-bubble.log` 与截图验证多行气泡样式。这些工作区证据不是本仓独立分发依赖。

本仓 README 受本地 exclude 规则忽略，仅为本地辅助；本文件未被忽略，包含完整运行与停用说明，可纳入未来代码提交，当前未提交。

真实浏览器通过真实 Bun、Java、Python、DeepSeek/Mongo 的完整联调仍需后续授权；本机浏览器配替身不是 `REAL_SERVICE`。未做真实手工回归、Docker 构建、对比度或 Lighthouse 完整评分，安全渲染与候选澄清也不构成回答准确性承诺。
