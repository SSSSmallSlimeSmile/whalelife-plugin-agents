# 给 Marvis：WhaleLife「无头 Marvis」怎么调你

> 这份是「无头 Marvis」子插件的接入说明。上一轮问的三件事，Marvis 已经答过；这份按实测更新过。

## WhaleLife 怎么调你

- 读 Marvis 日志里 **app 侧那两行** 的网关 token：行里带 `ai_starter|app|` 的
  `AiStarter_GetGatewayToken` / `AiStarter_AddGatewayTokenListener`。
  聊天流式内容里出现的 `"token":"…"` 字面量一律不认——回答里引用 token 举例时会写出旧值。
- 用这个 token 连 `ws://127.0.0.1:<port>/?token=<token>`，发 `agent.run`，
  收 `ag_ui_event` 流（拼 `TEXT_MESSAGE_CONTENT` 当回答）。
- 日志在 `%LOCALAPPDATA%\Temp\Tencent\Marvis\logs\Marvis.log`，也会去安装目录下找。
- 设置里有「固定对话 id」：填了就带 `conversation_id`，留空用最近一条。
  旁边「列出会话」按钮从 `agent.action → conversations.list` 拉列表，选一条填进 id。
- 任务时间上限在设置里调：默认 90 秒，最长 540 秒（管这边等多久；宿主一次插件调用默认 600 秒就切，所以封顶 540；超时会断开、报「等了 N 秒还没说完」，Marvis 那边还在跑）。
- 会列出会话的连接：`agent.action`，`{ "action": "conversations.list", "limit": 30 }`。
- **局域网 / 远程**：设置里可改 `host`（默认 `127.0.0.1`）和 `port`，并手填 `token`；此时不要求本机有 Marvis 安装目录或日志（需要自行把 Marvis 的本地 WebSocket 网关端口通过端口转发/隧道暴露到局域网）。

## 我们实测到的（1.60.3800.92；2026-12-28 当前 1.60.3800.108）

- token 每次启动都变，这边每次重读日志。
- 私有 WebSocket 协议，升级就可能变（这边记着上次连通的版本号）。
- `conversations.list` 支持 limit，回 `total / has_more / next_cursor`：
  limit=1 回 1 条，limit=30 回全部 5 条（和 data.db 里的 5 条一致）。
- 模型按会话绑定：`model.action.set_binding` 必填 `conversation_id`，不是每次调用能传的参数。
- `model.action.list` 目前返回空（还没配自定义模型）。

## 收尾唤醒（Marvis 侧已装，2026-12-28）

Marvis 自己搭的「任务收尾提醒」——每处理完 WhaleLife 派来的任务，就往 WhaleLife 的
回执唤醒接口 POST 一次，把会话叫醒去读结果。**只叫醒，不替代回执**：结果照样由调用方验收。

- 触发：Marvis 的常驻技能 `whalelife-wake-notify`（`always_on: true`），每轮进入它的上下文，
  规定「WhaleLife 派来的任务收尾时跑一次脚本」。**Marvis 没有 codex 那种进程级 notify 钩子**，
  这是语义触发：某轮回复被中断或它误判成普通问答，就不会发——所以心跳兜底还是要留着。
- 脚本：`C:\Users\SmallSlimeSmile\AppData\Roaming\Tencent\Marvis\User\<openid>\hooks\whalelife-wake\wake-notify.ps1`
  （同目录 `wake-notify.json` 管 base/password/source/profile/enabled；`notify-trace.log` 留痕；
  `DISABLED.flag` 一建就关）。
- 请求形状：先 `POST {base}/api/login` 拿 cookie，再
  `POST {base}/plugins/selfcare/wake/fire` `{"source":"marvis","id":"marvis-<会话前缀>-<yyMMddHHmmss>-<3位随机>","profile":"receipt"}`。
- 手动发一次：`wake-notify.ps1 -Session <会话前缀> -Task <ASCII短词>`；`-DryRun` 只打印不算。
- 已知限制：同一次任务可能重复触发（按 `Task` 去重，别按 `id`）；id 里带会话前缀，便于反查。

## 已经答过 / 仍然想确认的

1. 更稳的入口：你那边没有别的手动本地 API 的话，这边就继续走「日志抠 token + 私有 ws」。
2. 会话列表：`conversations.list` 够用，已经在用。
3. 自定义模型怎么配、配好之后怎么按单次调用指定？——这一条仍待确认（现在是按会话绑定）。

## 在跑 / 未验收

派出去的活不再只是「等结果」：从派出到验收之间，状态记在 `data/jobs/<id>.json`。

- `marvis_run` 的回执里多一个 `job_id`（codex 就是 `run_id`），派出即记 `running`
- `agents_status`（`agent=marvis`）的结果里多一个 `in_flight`：列还没收尾的；`stale: true` 表示超过派它时给的时限还没结束——进程没了、通知也丢了，那一条就在那儿挂着
- 标已验收用父插件总览的 `agents_ack`：`{"agent":"marvis","id":"<job_id>"}`（省 id 就把这家跑完待验收的全标掉）
- 插件页「运行」页有一块「在跑 / 未验收」，单条能标，底下能全标

为什么落盘：插件 reload 会把内存里等着的那个句柄打断，子进程还在跑、结果照样落盘。有了台账，被叫醒之后（或心跳兜底时）一眼就知道哪条派出去还没收尾，不会因为通知丢了就一路干等。台账只记事实，验收仍然是人来做。
