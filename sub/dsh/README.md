# 给 DSH：WhaleLife「无头 DSH」怎么调你

> 这份说明可以直接整段贴给 DSH（DeepSeek Harness 里的 AI），请它确认下面三件事。

## WhaleLife 怎么调你

- `D:\DSH\DeepSeek Harness.exe` + `ELECTRON_RUN_AS_NODE=1`，`--expose-internals <cli.js> --profile headless`
- 参数：`--json`、`--session-id <id>`（续会话）、`--permission-mode read-only|workspace-write|danger-full-access`、`--approval-policy never`、`--patch <yml>`
- 任务文本走 stdin（不走 argv）
- 改模型 / 思考程度：`--patch` 覆盖 `agent-default-model`

```
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-account
    model: deepseek-flash
    reasoningEffort: low
```

## 我们实测到的

- 成功判据：退出码 0 且 `final.reason.kind === 'completed'`；sessionId 从 `session` / `final` 事件拿
- 账号登录（`deepseek-account`）在 headless 下可用
- `--session-id` 传同一个值再发，就是续同一个会话

## 想请你确认的三件

1. `reasoningEffort` 的合法值清单是什么？（现在只试过 low / medium / high 这类字样）
2. 可用 provider / model 怎么列？（有没有命令或配置文件能读全）
3. 会话列表从哪儿读？（这边摸到 session_projcache 里有 title / cwd，有没有官方导出）

—— 答完这三个（或者说「照现在这样就行」）就好。
