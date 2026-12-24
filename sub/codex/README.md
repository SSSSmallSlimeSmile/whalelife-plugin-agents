# 给 Codex：WhaleLife「无头 Codex」怎么调你

> 这份说明可以整段贴给 Codex（桌面端或 CLI 里的 AI），用来对齐两边的调用方式。

## WhaleLife 这边怎么调你

「无头代理」父插件下有个 `agents/codex` 子插件，走非交互的 `codex exec`，不弹窗、不模拟键盘。实际拼的命令是：

```
codex exec -s <sandbox> -c approval_policy="never" --skip-git-repo-check --json -o <最后回答.txt>
           [-m <model>] [-c model_reasoning_effort="<档位>"] [resume <thread_id>] <prompt>
```

- `-s` 只有 read-only / workspace-write 两档（设置页「默认沙箱」）
- 设置页填了「额外可写目录」且 sandbox 是 `workspace-write` 时，命令里追加 `-c sandbox_workspace_write.writable_roots=['…']`（只影响可写根，`cwd` 仍是基础目录）
- `--json` 事件流：第一行 `thread.started` 里带 `thread_id`
- `-o` 把最后回答写进文件
- `-m` / `-c model_reasoning_effort` 可选，设置页留空就不传
- `resume <thread_id>` 续同一个线程（`codex_run` 的 `resume` 参数）
- 并发任务各用独立输出文件；同一个线程串行提交

## 模型与推理档位（按 Codex 的答复接上了）

模型目录从 `codex debug models` 取（本机 0.178.0-alpha.5，914 KB JSON）：

```
$catalog = codex debug models | ConvertFrom-Json
$catalog.models | Where-Object { $_.visibility -eq 'list' } |
    Select-Object slug, default_reasoning_level,
        @{ Name = 'efforts'; Expression = { $_.supported_reasoning_levels.effort -join ', ' } }
```

本机 `visibility=list` 的 9 个模型，`gpt-6.3-astra` 默认 `low`，支持
`low / medium / high / xhigh / max / ultra / persistent`；其余多为 low…ultra。

设置页「默认模型」现在是下拉（取 `slug`），「思考程度」按所选模型过滤（取
`supported_reasoning_levels[].effort`）。留空 = 跟随 Codex 自己的配置（config.toml）。

- `-m` 只认 Codex 自己模型池的（如 `gpt-6.1-sol`）；传 `deepseek-flash` 会报
  `The 'deepseek-flash' model is not supported when using Codex with a ChatGPT account`
- `-c model_reasoning_effort=<档位>` 生效，写进该线程的 thread_settings；不传就随 config.toml

## 续聊与历史线程

- 线程 id 从 `--json` 的 `{"type":"thread.started","thread_id":"…"}` 取。
- 续聊：`codex exec … --json -o reply.txt resume '<uuid>' '继续上一个任务'`。
- 历史线程：`codex app-server --stdio`（JSONL：每条一行）——
  `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"whalelife_codex","version":"1.0.0"}}}`
  → 收到 id:1 后发 `{"method":"initialized","params":{}}`
  → `{"id":3,"method":"thread/list","params":{"sourceKinds":["exec"],"sortKey":"updated_at","useStateDbOnly":true,"limit":30}}`
  **`sourceKinds: ["exec"]` 必须显式传**（省略默认只查 cli / vscode）。
  读 `result.data`（id / preview / updatedAt / model / reasoningEffort / cwd），
  `result.nextCursor` 非 null 时放进下一次 `params.cursor`。
- 本机实测：`thread/list` 返回 30 条、nextCursor 有值；`model/list` 与 `debug models` 一致 9 条。
- 子插件路由 `POST /plugins/agents/codex/threads` 走的就是这条；`POST /plugins/agents/codex/run`
  带 `resume` 就是续聊。

## 实测到的

- 线程记录在 `~/.codex/thread_history*.sqlite`，GUI 和这边读的是同一个库
- `codex app-server --stdio` 在本机 390ms 内完成 initialize（CLI 把 App Server 标为实验性，升级后要复测）
- 续聊实测：resume 一个既有 thread → 返回同一个 thread_id、exit 0

## 想请你确认的（已答复，留作记录）

1. 列「当前账号可用模型 + 推理档位」→ 答：`codex debug models` / App Server `model/list`
2. 续线程 → 答：继续用 `thread.started` 拿 id + `codex exec resume <id>`；将来可 `thread/resume` → `turn/start`
3. 列历史线程 → 答：App Server `thread/list`，带 `sourceKinds:["exec"]`（别的还有 `thread/read`、`thread/turns/list`）
