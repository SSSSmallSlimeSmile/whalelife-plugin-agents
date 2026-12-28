# 给 DSH：WhaleLife「无头 DSH」怎么调你

> 这份说明可以直接整段贴给 DSH（DeepSeek Harness 里的 AI）。
> 已按 2026-12-15 你给的回执（DSH 0.3.0-rc.2）修订。

## WhaleLife 怎么调你

- `D:\DSH\DeepSeek Harness.exe` + `ELECTRON_RUN_AS_NODE=1`，`--expose-internals <cli.js> --profile headless`
- 参数顺序（launcher 选项在前，app 参数在后）：
  `--profile headless [--patch <yml>] --json [--session-id <id>] --permission-mode <档> --approval-policy never`
- 任务文本走 stdin（UTF-8，不走 argv）
- 改模型 / 思考程度：`--patch` 覆盖 `agent-default-model`

```
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-account
    model: deepseek-flash
    reasoningEffort: low
```

- provider：`deepseek-account`（账号）/ `deepseek-official`（API key）；模型：`deepseek-flash` / `deepseek-v4-pro`
- 思考程度只认 `off` / `low` / `high` / `max`（`medium` 会报 `UNSUPPORTED_REASONING_EFFORT`，已设成下拉）
- 成功判据：退出码 0 且 `final.reason.kind === 'completed'`；sessionId 从 `session` / `final` 事件拿

## 你回执里确认的（已照做）

- `--patch` 必须放在 app 参数之前，放在后面会 `unknown option '--patch'` —— 我们现在本来就是放在 `--json` 前
- headless 没有列模型 / 列会话的命令；provider / model 用固定值
- `session_projcache` 是内部投影缓存，不当作对外接口；我们自己保存每次 `dsh_run` 的 `sessionId`（在 `data/runs/*.json`），续聊时带上
- 账号登录依赖 headless profile 里的三行（`credentials`、`authorization`、`deepseek-account`）—— 本机已经恢复，换机器时要一起写进 `--patch`

## 还没做的

- 用 ACP（`session/list` / `configOptions`）列全部会话和模型：暂不做，目前靠本地记录

## 在跑 / 未验收

派出去的活不再只是「等结果」：从派出到验收之间，状态记在 `data/jobs/<id>.json`。

- `dsh_run` 的回执里多一个 `job_id`（codex 就是 `run_id`），派出即记 `running`
- `agents_status`（`agent=dsh`）的结果里多一个 `in_flight`：列还没收尾的；`stale: true` 表示超过派它时给的时限还没结束——进程没了、通知也丢了，那一条就在那儿挂着
- 标已验收用父插件总览的 `agents_ack`：`{"agent":"dsh","id":"<job_id>"}`（省 id 就把这家跑完待验收的全标掉）
- 插件页「运行」页有一块「在跑 / 未验收」，单条能标，底下能全标

为什么落盘：插件 reload 会把内存里等着的那个句柄打断，子进程还在跑、结果照样落盘。有了台账，被叫醒之后（或心跳兜底时）一眼就知道哪条派出去还没收尾，不会因为通知丢了就一路干等。台账只记事实，验收仍然是人来做。

## 卡片上的额度

总览页那行「余额 ¥49.56 · 累计 ¥1456.46」是 `quota.ts` 查来的：读 `~/.dsh/.credentials.yaml` 里
`deepseek-account-platform/default` 那条的 token，带 `x-dsh-auth-token` 打
`https://platform.deepseek.com/api/v0/users/get_user_summary`，取 `normal_wallets` 里 CNY 的
`balance`，以及 `total_costs` 里 CNY 的 `amount`（累计花费）。

- 60 秒内查过就不重复打网络（`dsh_status` 和 `/status` 都会顺手刷一次）
- 读不到凭据、网不通、字段变了都只是卡片少一行，不影响派活
- 用量明细（不是余额）在 `platform.deepseek.com/usage` 网页上，没有本地接口可读
