# 给 Codex：WhaleLife「无头 Codex」怎么调你

> 这份说明可以直接整段贴给 Codex（桌面端或 CLI 里的 AI），请它确认下面三件事。

## WhaleLife 这边怎么调你

「无头代理」父插件下有个 `agents/codex` 子插件，走非交互的 `codex exec`，不弹窗、不模拟键盘。实际拼的命令是：

```
codex exec -s <sandbox> -c approval_policy="never" --skip-git-repo-check --json -o <最后回答.txt>
           [-m <model>] [-c model_reasoning_effort="<档位>"] [resume <thread_id>] <prompt>
```

- `-s` 只有 read-only / workspace-write 两档（设置页「默认沙箱」）
- `--json` 事件流：第一行 `thread.started` 里带 `thread_id`
- `-o` 把最后回答写进文件
- `-m` / `-c model_reasoning_effort` 可选，设置页留空就不传
- `resume <thread_id>` 续同一个线程（`codex_run` 的 `resume` 参数）

## 我们实测到的

- `-m` 只认 Codex 自己模型池的（如 `gpt-6.1-sol`）；传 `deepseek-flash` 会报
  `The 'deepseek-flash' model is not supported when using Codex with a ChatGPT account`
- `-c model_reasoning_effort=<档位>` 生效，写进该线程的 thread_settings；不传就随 config.toml
- 档位因模型而异：`gpt-6.3-astra` 支持 low / medium / high / xhigh / max / ultra / persistent，默认 low
- 线程记录在 `~/.codex/thread_history*.sqlite`，GUI 和这边读的是同一个库

## 想请你确认的三件

1. 除了 `~/.codex/models_cache.json`，有没有命令能直接列「当前账号可用模型 + 各模型支持的 reasoning 档位」？（比如 `codex models` 之类）
2. 续线程除了 `codex exec resume <thread_id>`，还有更稳的方式吗？thread_id 现在是从 `--json` 的 `thread.started` 拿的。
3. 有没有官方入口能列历史线程？（我们现在直接读 sqlite）

—— 答完这三个（或者说「照现在这样就行」）就好。
