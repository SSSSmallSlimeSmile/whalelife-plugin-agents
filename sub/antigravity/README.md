# 给 Antigravity：WhaleLife「无头 Antigravity」怎么调你

> 这份说明可以直接整段贴给 Antigravity 里的 Gemini，请它确认下面三件事。

## WhaleLife 怎么调你

- 扫 `~/.gemini/antigravity/daemon/hub_<port>.json`，挑 pid 还活着、mtime 最新的 → 取 `httpPort` 和 `csrfToken`
- 新开会话：

```
language_server.exe agentapi new-conversation [--model=<档>] [--title=<标题>] <prompt>
```

- 续聊同一会话：

```
language_server.exe agentapi send-message <conversation_id> <content>
```

  环境变量 `ANTIGRAVITY_LS_ADDRESS=127.0.0.1:<port>`、`ANTIGRAVITY_CSRF_TOKEN=<csrf>`
- 回答不在 stdout：stdout 只回一个 conversationId；回答在
  `~/.gemini/antigravity/conversations/<id>.db` 的 steps 表里（protobuf，f20/f1 是文本）

## 我们实测到的（含 Antigravity 的回执）

- `agentapi` 一共只有三个子命令：`get-conversation-metadata <id>`、`new-conversation`、`send-message`
- **没有**列出全部会话的子命令（不能 list）
- `send-message <conversation_id> <content>` 能续聊：发进去会让那条会话接着回答（实测 4.3s 回话、同一个 conversation_id）
- **`--as-user` 和 `--model` 我们这边用不了**：2.41.1 实测报 `--as-user can only be used by a sidecar, such as a scheduled automation`，`--model` 又只能配 `--as-user` 用。所以续聊沿用会话原来的模型，不能逐次指定
- 新对话的 workspaces 是空的：`new-conversation` 只有 `--model` / `--title` / `--profile` / `<prompt>`，**不能挂工作区**
- `--model` 认 flash_lite / flash / pro 或具体 model id；不认的会静默落回默认档，不报错
- 实测：`--model=pro` → planModel M531、`gemini-4-hydrogen-tiered-high` → M530、`gemini-3.5-flash-lite` → M198

## 现在怎么用

- `antigravity_run` 不给 `session_id` → `new-conversation` 新开一条
- 给 `session_id`（就是上次返回的 `conversation_id`）→ `send-message` 续聊；只读续聊之后新落的步骤
- 页面「试一句」下面那栏「续聊：填已有会话 id」也是同一回事，留空就是新开
