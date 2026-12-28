# 无头 OpenCode（HTTP API）· 接入说明

WhaleLife 的 `agents/opencode` 子插件通过 **OpenCode 本地 HTTP API** 调 OpenCode Desktop / `opencode serve`，支持两种部署：

- **本机 / Docker 同机**：自动读取 OpenCode 的 `service.json` 发现地址和密码，适用于 Linux / Windows / macOS；
- **局域网**：在设置里填 OpenCode 所在机器的 `server_url`（如 `http://192.168.1.11:28894`）和 HTTP 密码，WL 容器无需安装 OpenCode。

## WhaleLife 怎么调它

OpenCode 的后台服务（Desktop 自带或 `opencode serve`）提供 HTTP API，认证是 **Basic**：用户名固定 `opencode`，密码在服务所在机器的：

```
~/.config/opencode/service.json                 # 或 $XDG_CONFIG_HOME/opencode/service.json
~/.local/state/opencode/service.json            # 或 $XDG_STATE_HOME/opencode/service.json
```

文件里 `hostname`/`port`（或 `url`）决定地址，`password` 是密码；监听在 `0.0.0.0` 时本机访问自动换成 `127.0.0.1`。也可以用环境变量 `OPENCODE_SERVER_URL` / `OPENCODE_SERVER_PASSWORD`。

一次任务的 HTTP 流程：

1. `POST /api/session` 新建会话（可带 `agent` / `model` / `location.directory`；自动批准时附加 allow 规则；会话在 OpenCode Desktop 里可见）；
2. `POST /api/session/{id}/prompt` 发送文本；
3. `POST /api/experimental/session/{id}/wait` 等待完成（超时则 `POST /api/session/{id}/interrupt`）；
4. `GET /api/session/{id}/message?order=desc&limit=100` 读取本轮回答（assistant 的 `text` 分片拼起来）、工具次数、token/费用与 `idle.outcome`。

续聊：传上次回执的 `session_id`，必要时先调 `/api/session/{id}/model`、`/api/session/{id}/agent` 切换设置。

### CLI 回退

只有在 **未显式配置 `server_url`** 且本机 HTTP 自动发现/连接失败时，若 `fallback_cli` 开启且本机找到 `opencode-cli` / `opencode`，才回退执行：

```
opencode run --format json [--session <id>] [--model <provider/model>] [--agent <name>] [--auto] [--standalone]
```

任务文本走 stdin；逐行 JSON 事件里取 `text`、`sessionID`。显式配置了局域网 `server_url` 时不会悄悄回退成本机 CLI。

## 工具

| 名称 | 危险 | 说明 |
| --- | --- | --- |
| `opencode_status` | safe | 查看 HTTP 服务是否在线（地址/来源/版本/pid/局域网 URLs）、CLI 回退、默认设置和最近记录 |
| `opencode_run` | ask | 派一句，同步等回答；支持 `session_id` / `cwd` / `model` / `agent` / `timeout_seconds` |

## 设置项

| 字段 | 说明 |
| --- | --- |
| `server_url` | OpenCode HTTP 地址；留空自动发现本机 `service.json`。局域网示例 `http://192.168.1.11:28894`；Docker 访问同机 Windows 示例 `http://host.docker.internal:28894` |
| `password` | HTTP Basic 密码（`service.json` 的 `password`）；留空时若本机有 `service.json` 自动读取；连局域网请填 |
| `default_cwd` | 默认工作目录（OpenCode 服务所在机器上的路径），留空用服务默认 |
| `model` | 默认模型，设置页为下拉菜单（来自 OpenCode `GET /api/model` 的 chat 模型，值 `provider/model`）；留空用 OpenCode 默认 |
| `agent` | 默认 agent，设置页为下拉菜单（来自 OpenCode `GET /api/agent`，如 build / plan）；留空用 OpenCode 默认 |
| `timeout_seconds` | 单次最多等多少秒（5~3600，默认 300），超时中断会话 |
| `auto_approve` | 权限策略下拉：`auto`（默认）= 自动批准未明确拒绝的权限（会话创建时附加 `{"action":"*","resource":"*","effect":"allow"}`）；`ask` = 不自动批准，遇到权限询问会等到超时 |
| `fallback_cli` | 未配置 `server_url` 且 HTTP 不可用时是否回退本机 CLI，默认开 |
| `cli_path` | CLI 回退用的 `opencode-cli` / `opencode` 路径，留空自动查找 |

## 局域网部署建议

- 在 OpenCode 所在机器上让服务监听局域网：Desktop 的 `service.json` 常见为 `0.0.0.0:28894`（`GET /api/info` 会返回可访问的 `urls`，如 `http://192.168.1.11:28894`）；或手动 `opencode serve --hostname 0.0.0.0 --port 28894`。
- 确认防火墙放行该端口；在 WL 的插件设置里填 `server_url` 和 `password`（或给 WL 容器设环境变量 `OPENCODE_SERVER_URL` / `OPENCODE_SERVER_PASSWORD`）。
- 在 `opencode_status` 或页面「查一次」里看到「模式 http · 服务 在线」即接通；不要求 WL 容器内安装 OpenCode。

## 边界

- `/api/*` 在 OpenCode 文档里部分标注 experimental（尤其 `/api/experimental/session/{id}/wait`）；版本升级后字段可能调整，优先报告清晰错误而不是静默成功。
- `server_url` / `password` 是明文保存在插件 `data/config.json`；注意 WL 控制台的访问权限。
- 不读取也不修改 OpenCode 的数据库；会话可见性由 OpenCode 服务自身决定。
- HTTP 模式下 `cwd` 是 **OpenCode 服务所在机器** 的路径，容器里填本机容器路径无意义。

## 在跑 / 未验收

派出去的活不再只是「等结果」：从派出到验收之间，状态记在 `data/jobs/<id>.json`。

- `opencode_run` 的回执里多一个 `job_id`（codex 就是 `run_id`），派出即记 `running`
- `agents_status`（`agent=opencode`）的结果里多一个 `in_flight`：列还没收尾的；`stale: true` 表示超过派它时给的时限还没结束——进程没了、通知也丢了，那一条就在那儿挂着
- 标已验收用父插件总览的 `agents_ack`：`{"agent":"opencode","id":"<job_id>"}`（省 id 就把这家跑完待验收的全标掉）
- 插件页「运行」页有一块「在跑 / 未验收」，单条能标，底下能全标

为什么落盘：插件 reload 会把内存里等着的那个句柄打断，子进程还在跑、结果照样落盘。有了台账，被叫醒之后（或心跳兜底时）一眼就知道哪条派出去还没收尾，不会因为通知丢了就一路干等。台账只记事实，验收仍然是人来做。

## 卡片上的额度（严格说是「用量」）

OpenCode 没有可查的账号余额：它不收订阅费，账号侧也没有余额接口
（`/api/experimental/usage/limits` 回 `data: null`，`auth list` 是空的 —— 012 号活已经查过一遍）。

能拿到的是本地用量：`opencode-cli stats --json`。卡片那行「用量 5 次 · 7.8万 tokens · 4 个会话」
就是这么来的（`quota.ts`，5 分钟内不重跑，跑一次约一两秒）。

- 读不到 CLI、或者 stats 报错，卡片就少一行，不影响派活
- `cost` 现在是 0（本机走的是免费额度）；非 0 时会多显示一个 `¥x.xx`
