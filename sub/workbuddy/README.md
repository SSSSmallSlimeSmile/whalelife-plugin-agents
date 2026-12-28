# 无头 WorkBuddy（CodeBuddy CLI）· 接入说明

WhaleLife 的 `agents/workbuddy` 子插件调 WorkBuddy。网关（`--serve`）在跑时走 ACP 会话（有 `session_id`、可续聊）；网关不在时退回 CodeBuddy CLI 的 `-p`。

## WhaleLife 怎么调它

- 命令：`node codebuddy -p "<prompt>" --output-format text`（node 与 CLI 入口按版本目录自动扫，升级能跟上）
- 环境变量：`CODEBUDDY_FORCE_LITE_WB_BUNDLE=1`、`CODEBUDDY_INTERNET_ENVIRONMENT=internal`、`NO_COLOR=1`
- 工具：`agents_status`（`agent=workbuddy`，只读：装在哪、版本、登录态、ACP 网关就绪）/ `workbuddy_run`（同步等它说完；传 `session_id` 就是续聊，省略则新开）
- 登录态：CLI 自己的存储。2026-12-15 走过一次 ACP `authenticate` 之后，`-p` 就不再报 `Authentication required`
- 备用的两条：设置里手填 token（走 `CODEBUDDY_AUTH_TOKEN`），或读 `~/.workbuddy/whalelife-token.json` 里的 `authToken`

## 走哪条路

- 网关在跑且有网关密码（`~/.codebuddy/settings.json` 的 `gateway.password`） → ACP：`connect` → `initialize` → `session/new`（带 `session_id` 就 `session/load`） → `session/prompt` → `DELETE` 关连接；回执带 `session_id` / `resumed` / `stop_reason`
- 网关没起（或 ACP 半路失败） → 退回 `-p`，那一句没有 `session_id`
- 页面「会话」区可以列会话（`GET /api/v1/sessions?cwd=*`），选一条填进「续聊会话 id」就接着聊
- **局域网 ACP**：在设置里填 `acp_url`（如 `http://192.168.1.11:8765`）和 `gateway_password`，就能从 WL 容器/其他机器走 ACP 派活、续聊、列会话，不要求本机装 node/CLI。需要在运行 WorkBuddy 的机器上把网关开到局域网：`codebuddy --serve --host 0.0.0.0 --port 8765`（或对应版本的 serve 命令），密码取 `~/.codebuddy/settings.json` 的 `gateway.password`；显式填了 `acp_url` 但网关不通时不会退回本机 `-p`。

## 实测到的（2026-12-15 ~ 16，CLI 2.185.0 / 5.13.1）

- `-p` 一句 7–10 秒，回纯文本：「收到」
- ACP 走 `--serve` 网关的 HTTP：`POST /api/v1/acp/connect` → `POST /api/v1/acp`（`Accept: text/event-stream`）→ `initialize` → `authenticate {methodId:"internal"}` → `session/new` → `session/prompt`，全程 5 秒
- `authenticate` 会回一个 `_codebuddy.ai/authUrl` 授权页；授权完成后登录态由 CLI 自己保存，之后 `-p` 也通了
- `--acp` 走 stdio 在这版 lite 包里没有输出（退出码 0），所以上面走的是 serve 的 HTTP

## 想请你确认的两件事

1. 登录态过期时，重走一次 ACP `authenticate` 是不是最好的办法？
2. 有哪些可用模型、怎么写进 `-p`？（界面里看到 `glm-5v-turbo` 之类，但我们没找到列模型的命令）

## 在跑 / 未验收

派出去的活不再只是「等结果」：从派出到验收之间，状态记在 `data/jobs/<id>.json`。

- `workbuddy_run` 的回执里多一个 `job_id`（codex 就是 `run_id`），派出即记 `running`
- `agents_status`（`agent=workbuddy`）的结果里多一个 `in_flight`：列还没收尾的；`stale: true` 表示超过派它时给的时限还没结束——进程没了、通知也丢了，那一条就在那儿挂着
- 标已验收用父插件总览的 `agents_ack`：`{"agent":"workbuddy","id":"<job_id>"}`（省 id 就把这家跑完待验收的全标掉）
- 插件页「运行」页有一块「在跑 / 未验收」，单条能标，底下能全标

为什么落盘：插件 reload 会把内存里等着的那个句柄打断，子进程还在跑、结果照样落盘。有了台账，被叫醒之后（或心跳兜底时）一眼就知道哪条派出去还没收尾，不会因为通知丢了就一路干等。台账只记事实，验收仍然是人来做。
