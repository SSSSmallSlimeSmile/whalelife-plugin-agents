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
