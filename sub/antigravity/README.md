# 给 Antigravity：WhaleLife「无头 Antigravity」怎么调你

> 这份说明可以直接整段贴给 Antigravity 里的 Gemini，请它确认下面三件事。

## WhaleLife 怎么调你

- 扫 `~/.gemini/antigravity/daemon/hub_<port>.json`，挑 pid 还活着、mtime 最新的 → 取 `httpPort` 和 `csrfToken`
- 跑：

```
language_server.exe agentapi new-conversation [--model=<档>] [--title=<标题>] <prompt>
```

  环境变量 `ANTIGRAVITY_LS_ADDRESS=127.0.0.1:<port>`、`ANTIGRAVITY_CSRF_TOKEN=<csrf>`
- 回答不在 stdout：stdout 只回一个 conversationId；回答在
  `~/.gemini/antigravity/conversations/<id>.db` 的 steps 表里（protobuf，f20/f1 是文本）

## 我们实测到的

- 每次都是 `new-conversation`，没法续、没法列会话
- 新对话的 workspaces 是空的（没挂工作区）
- `--model` 认 flash_lite / flash / pro 或具体 id；不认的会静默落回默认档，不报错
- 实测：`--model=pro` → planModel M531、`gemini-4-hydrogen-tiered-high` → M530、`gemini-3.5-flash-lite` → M198

## 想请你确认的三件

1. `language_server.exe agentapi` 还有哪些子命令？有没有能列会话、或在已有 conversation 上继续发的？
2. `--model` 的合法值有哪些（档位名 / 具体 model id 清单）？
3. 能不能给新对话挂工作区（workspace）？

—— 答完这三个（或者说「照现在这样就行」）就好。
