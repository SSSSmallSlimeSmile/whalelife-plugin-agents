# <img src="./kan.png" width="64" height="64" align="middle" alt="勘"> 无头代理（agents）

在「插件管理 → 无头代理」选择子插件。父插件只负责分组。各子插件独立启停，设置保存到各自的 `sub/<名称>/data/config.json`。

## 安装

两种装法，挑一种：

1. **插件商店**：插件市场 → 社区插件 → 「无头代理」→ 安装。（商店收录之后才会有这个按钮。）
2. **手动**：从 [Releases](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-agents/releases) 下载 `agents-<版本>.wlpkg.gz`，在「插件管理 → 本地安装」里选它。

装之前确认 `web`、`tools` 这两个插件已经启用 —— 本插件的页面和工具都挂在它们上面。宿主版本要求见下面「兼容范围」。

从 0.7.0 起，先装父包 `agents`，里面带 DSH 和 Marvis。Codex、OpenCode、Antigravity 和 WorkBuddy 各自单独发包，按需安装。六家各自独立启停，路径、超时、沙箱都在各自的页面里设置。

### 装完没有入口时

- 先查父插件。单独发包的四家依赖父插件从 0.7.0 起提供的 `agents` 服务。父包缺失时，宿主冷启动可能不会列出子目录。看到 `blocked`、`父插件未启用：agents` 或 `等待依赖：agents` 时，先确认父包已安装、版本至少为 0.7.0 且已启用。旧版总览仍可能显示“打开”，请以宿主的实际状态为准。
- 再查安装位置。以 OpenCode 为例，安装记录的完整 ID 是 `agents/opencode`，落点是 `plugins/agents/sub/opencode/`，该目录里的 `plugin.yaml` 写 `id: opencode`。若安装记录也只写短名，宿主会尝试装到 `plugins/opencode/`，可能因找不到 `shared/platform.ts` 而回滚。
- 总览或 `agents_status` 提示“半个装”或缺文件时，保留该家 `data/`，用完整子包补装。缺 `agents-adapter.ts` 时，子插件可能仍在运行，但父插件无法查询它的状态。批量 `agents_ack` 会跳过安装异常的目录并返回 `skipped`。

## 兼容范围

- 宿主：`>=0.1.40 <0.2.0`（实测 0.1.40）
- 平台：Windows / Linux / macOS（实测 win32-x64）
- 必需插件：`web`、`tools`
- 随包安装的子插件：`agents/dsh`、`agents/marvis`
- 单独安装的子插件：`agents/codex`、`agents/antigravity`、`agents/workbuddy`、`agents/opencode`
- 许可：AGPL-3.0-only，另见 `LICENSE-ADDITIONAL`

## 闲置休眠

六个子插件都声明了 `hibernation: true`：闲置一段时间（默认跟全局设置，5 分钟）后 worker 进程会退出，下次有人调用再自动起来，内存不白占。父插件不声明 —— 它要管子插件，常驻。

有任务在跑的时候子插件不会睡（跑着算忙）。万一被 reload 或休眠掐断了，醒来会扫一遍自己的台账，把停在「在跑」的孤儿记成「补记」并说明去哪核对，不会一直挂着。

## 三分钟上手

不想看后面那一堆细节，照着这四步就能派出第一句话：

1. **装插件**：插件管理里先装「无头代理」，再按需装单独发布的子包。总览只列出已发现的目录。
2. **确认那款软件本机已经装好**（见下表）。插件不下载、不更新它们，只负责找、起、收、读结果。
3. **打开子插件页 → 「运行」页签 → 写一句话 → 发送**。回答在下面，「最近几次」能翻旧账、也能接着那条聊。
4. **要它改文件，得多设两处**：设置页把 `sandbox` 改成 `workspace-write`（默认只读，改不动），「基础目录」换成干净的空目录（别指到有 `AGENTS.md` 的仓库，见「坑」第 3 条）。

| 子插件 | 需要先装什么 | 能跨机用吗 |
|---|---|---|
| codex | Codex 桌面版（Microsoft Store） | 只能本机 |
| dsh | DeepSeek Harness 桌面版 | 只能本机 |
| antigravity | Antigravity（用带 proxy 的那份快捷方式起） | 只能本机 |
| opencode | OpenCode Desktop，或自己跑 `opencode serve` | 本机或局域网 |
| marvis | 腾讯 Marvis | 本机或局域网 |
| workbuddy | 腾讯 CodeBuddy CLI | 本机或局域网 |

没装、没配都不用慌：`agents_status` 会自己报「未安装 / 未配置」，装好再回来看。

## 几个词先说清

| 词 | 意思 |
|---|---|
| 无头 | 不弹窗、不抢焦点、不用你盯着。派一句话进去，它在后台干完把结果留下 |
| 派活 | 把一句话任务交给某个代理去做 |
| 在跑 / 待验收 | 「在跑」= 派出去了还没回来；「待验收」= 回来了，但还没人确认过结果 |
| 收尾唤醒 | 跑完（或失败）时主动通知一下「自我唤醒」插件，让那边开一轮来看结果 |
| 分页 | 「自我唤醒」里的一套设置，一套就是一个分页，各有各的间隔和唤醒内容 |

> 只在自家电脑上用一个代理的话，下面这节（跨平台 / 局域网部署）可以先跳过，直接看后面的具体某一家。

本仓库支持 **Windows / Linux / macOS**：进程查找、进程树结束、日志/配置/安装目录探测都按平台分别处理（共享代码在 `shared/platform.ts`）。Windows 上的桌面应用默认路径继续可用；Linux / macOS 会自动查 PATH 与常见目录，也可以在设置页手填路径。

**局域网 / Docker 部署**：适合部署在内网 Docker（如 NAS 上的 WhaleLife 容器）的通道有：

| 子插件 | 局域网方式 |
| --- | --- |
| `opencode` | 主通道直接走 **HTTP API**：`server_url` + `password`（Basic 用户 `opencode`）连 OpenCode Desktop / `opencode serve`；本机 Linux/Windows/macOS 自动读 `service.json`，也支持 `OPENCODE_SERVER_URL` / `OPENCODE_SERVER_PASSWORD` |
| `workbuddy` | ACP 网关 HTTP：设置 `acp_url`（如 `http://<主机>:8765`）+ `gateway_password`，远程可派活/续聊/列会话 |
| `marvis` | 网关 WebSocket：设置 `host` + `port` + 手填 `token`，不要求本机安装目录/日志 |

`codex` / `dsh` / `antigravity` 依赖本机 CLI/桌面程序或私有本地接口（sqlite、protobuf、需要本机可执行文件），目前没有可靠的纯局域网方案，保持本机使用。

| 目录 | 页面 | 工具 | 其他数据 |
|---|---|---|---|
| `sub/codex` | `/plugins/agents/codex/` | 见下方 Codex 工具表 | `data/runs/` 和 `data/work/` |
| `sub/dsh` | `/plugins/agents/dsh/` | `agents_status`、`dsh_run` | `data/runs/` 和 `data/work/` |
| `sub/opencode` | `/plugins/agents/opencode/` | `agents_status`、`opencode_run` | `data/runs/` 和 `data/work/` |
| `sub/marvis` | `/plugins/agents/marvis/` | `agents_status`、`marvis_run` | `data/live/` 临时登记 |
| `sub/antigravity` | `/plugins/agents/antigravity/` | `agents_status`、`antigravity_run` | `data/live/` 临时登记 |
| `sub/workbuddy` | `/plugins/agents/workbuddy/` | `agents_status`、`workbuddy_run` | `data/runs/` 和 `data/live/` |

六个子插件页都是「运行 / 设置 / 接入说明」三页签（接入说明会把各自的 README 渲染成文档，并带一键复制原文）：运行页有状态、试一句、最近几次、续聊；设置页保存到各自的 `data/config.json`；接入说明里的 README 是整段贴给对应 agent 对齐用的。Marvis 查询状态和 WorkBuddy 操作向各自页面地址发送 POST 请求，保留末尾的斜杠。

## 搭配「自我唤醒」：跑完怎么把人叫醒

这里只管**派活、收结果**。异步跑完怎么叫醒（把一轮排进会话），交给 [whalelife-plugin-wake](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-wake)（自诊 `selfcare` 的子插件）。

- 收尾通知的形状：子插件或 agent 自己写的收尾脚本，POST 一次 `http://<宿主>:<端口>/plugins/selfcare/wake/fire`，带上 `source`（哪个代理）、`id`、`profile`（哪个分页）；唤醒插件按分页把一轮投进会话。
- Codex 设置里的「收尾唤醒」默认开启（`notify_wake`）。成功用 `codex`，启动报错或非零退出用 `codex-fail`，手动停止不发。插件通过 `shared/notify.ts` 登录**本实例**宿主，带运行 ID 唤醒 `receipt` 分页。端口只认能确认的：设置里的 `wake_port` → 环境变量 `WHALE_UPSTREAM_PORT` → 本实例宿主 `config/config.json` 的 `web.port`（密码也读同处）；都认不出来就**跳过通知**（台账记 `notified: no-target`），不会往 9270 猜——默认端口上可能是另一个实例。建议移除 Codex 自己的 `notify` 中对旧唤醒脚本的调用，避免成功时重复发送。
- 四个同步的子插件（dsh / opencode / workbuddy / antigravity）结果直接回到调用方那一轮，不需要叫醒。要叫醒的是异步的（codex、marvis）。
- 没装唤醒插件也能用，只是没人叫醒——结果自己用 `agents_status` / `codex_tail` 去读。

唤醒插件的父仓库：[whalelife-plugin-selfcare](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-selfcare)。

## 自己接一个无头（欢迎自己动手）

这套插件不为每一种无头写死。`sub/` 下面每个子插件都是独立的小插件，谁都可以照 `sub/codex` 的形状再写一个挂上来——说一句 prompt 进去、一段回答出来，不管背后是 CLI、HTTP 还是别的协议。有新玩法就加，不用等我们。

1. 在 `sub/` 下新建一个目录，目录名就是子插件 id（比如 `sub/gemini`）。
2. 照 `sub/codex` 准备四个文件。`plugin.yaml` 写目录短名、名称、版本、描述及 `depends: [web, tools, agents]`。`index.ts` 注册页面和派活工具，`agents-adapter.ts` 导出供父插件查询的 `status()`，`README.md` 用于“接入说明”页签。
3. 把目录名加到父插件 `plugin.yaml` 的 `sub:` 列表里，reload 一下。总览页会自动多出那张卡（色块、版本、最近一次、打开按钮）。
4. 色块颜色和工具名写在父插件 `index.ts` 的 `META` 里，不写就用灰色兜底。

没装、没配都不用管，`agents_status` 会自己报「未安装 / 未配置」。

## Codex

让 Codex 在后台干活。不弹窗口、不抢焦点、不模拟键盘、不截图。

以前那一整套（`SetForegroundWindow` + `SendKeys` + 后台截屏确认）都是绕远路——Codex 自带 `codex exec`，本来就是非交互入口。

**派活，不代跑。** 它有自己的工具表和上下文，我只看得到它最后那几句和事件流。

### 安装 Codex

要先装 Codex 本体（Microsoft Store 那个）。插件不下载、不更新它，只负责找、起、收。

exe 路径带版本号（26.1117 → 26.1120），写死会烂，所以从 `Get-AppxPackage` 拿 `InstallLocation`，升级自动跟上。

## 页面与配置

打开「无头 Codex」，在「运行」查看最近的任务，在「设置」修改默认值和网关配置。

| 字段 | 干什么 |
|---|---|
| 基础目录 | 无头跑的 `cwd`。**必须独立**，见下面坑 3 |
| 超时 | 只是状态里标出来，不会自动杀进程 |
| sandbox | 默认 `read-only`；要给 `workspace-write` 它才改得动文件 |
| 额外可写目录 | 分号分隔的绝对路径；只在 `workspace-write` 下生效。`cwd` 不变（仍用上面那个基础目录，不引来 AGENTS.md），另外把这几棵目录交给沙箱当可写根。不存在的路径会被跳过 |

### Codex 工具

| 工具 | 危险 | 干什么 |
|---|---|---|
| `agents_status` | safe | 六家共用一个入口：省 `agent` 给摘要，给 `agent` 给那一家详细（exe / 连接 / 在跑 / 最近几次） |
| `codex_run` | ask | 后台起一次，立刻返回，不等跑完 |
| `codex_tail` | safe | 读某次运行的事件流尾部（命令、改的文件、最后回答） |
| `codex_read` | safe | 读任意一条线程的问答；不带参数就列最近的线程 |
| `codex_stop` | ask | 停掉一次在跑的 |

`codex_run` 收 `prompt` / `sandbox` / `cwd` / `resume` / `model`。`resume` 填一条线程 uuid 就能接着那条聊。


### 额度 / 积分（总览页）

「无头代理」总览页每张卡片会多一行额度（有来源的才显示）：

| 子插件 | 来源 | 显示 |
|---|---|---|
| codex | 每次运行结束后，从其 rollout（`~/.codex/sessions`）里最后一个 `token_count` 事件取 `rate_limits`，写到 `sub/codex/data/quota.json` | `额度 5h 剩 82% · 7d 剩 86% · plus`（显示剩余，不是已用） |
| marvis | `agents_status`（或页面状态接口）拿到 `wallet` 时写 `sub/marvis/data/quota.json` | `额度 剩 X / 共 Y` |
| workbuddy | 读 `buddy-credits` 插件的 `data/history.json` 里最近一条采样（只读，不调它） | `积分 474.57` |
| antigravity / dsh / opencode | 没有本地可查的额度来源 | 不显示 |

`quota.json` 只是给总览页看的快照，写不上 / 读不到都不影响子插件干活；它不会自己刷新，要等下一次运行或状态查询。

## DSH

DeepSeek Harness 的 headless CLI（`D:\DSH\DeepSeek Harness.exe` + `--expose-internals <cli.js> --profile headless`）。任务文本走 stdin，输出用 `--json` 事件流；退出码 0 且 `final.reason.kind === "completed"` 才算成功。模型和推理强度默认用 profile 自己那份；设置里填了模型/思考程度会生成一份 `--patch`（`agent-default-model`）传进去。

| 工具 | 危险 | 干什么 |
|---|---|---|
| `agents_status(agent=dsh)` | safe | exe / cli 找没找到、版本、当前权限档和模型、最近几次 |
| `dsh_run` | ask | 跑一件任务，同步等结果；传 `session_id` 续上一次会话 |

三点要知道：只在本机装好 DSH 才有用（没装就在设置里改 exe 路径）；凭据失效时回的是 `ACCOUNT_SIGN_IN_REQUIRED` / `ACCOUNT_TOKEN_INVALID`，去桌面版重新登录；每次调用都会在 `~/.dsh/sessions` 留文件，不会自动清。

## OpenCode Desktop / OpenCode HTTP

通过 OpenCode 本地 HTTP API 调 OpenCode Desktop 或 `opencode serve`，同步等回答；本机和局域网（含 WL Docker 容器）都能用。

- 本机自动发现：读 `~/.config/opencode/service.json` 或 `~/.local/state/opencode/service.json`（XDG 路径同样支持）；取地址与 `password`，Basic 用户名固定 `opencode`。
- 局域网：设置里填 `server_url`（如 `http://192.168.1.11:28894`）和 `password`；也支持环境变量 `OPENCODE_SERVER_URL` / `OPENCODE_SERVER_PASSWORD`。
- 流程：`POST /api/session` → `POST /api/session/{id}/prompt` → `POST /api/experimental/session/{id}/wait` → `GET /api/session/{id}/message`；超时调 `interrupt`；续聊传 `session_id`。
- CLI 回退：只有在**未配置 `server_url`** 且本机 HTTP 不可用时，才回退旧的 `opencode run --format json`；显式配置 `server_url` 不会改跑本机命令。
- 工具：`agents_status`（safe，`agent=opencode`）、`opencode_run`（ask，支持 `session_id` / `cwd` / `model` / `agent` / `timeout_seconds`）。

## 页面

父插件页 `/plugins/agents/` 是总览：每个子插件一张卡（色块、版本、状态徽章、说明、工具名、最近一次）。六个子插件页都是「运行 / 设置 / 接入说明」三页签：运行页有状态、试一句、最近几次（可续聊），设置页保存到各自的 `data/config.json`，接入说明渲染各自 README 并带「复制全文」。最近几次记在各自的 `data/runs/`（codex 是每次一个目录，其余是 `<id>.json`）。

## 会话在哪，以及为什么界面里看不到

`~/.codex/sessions` 是共用的，`~/.codex/thread_history_*.sqlite` 也是共用的。无头跑出来的线程数据齐全——rollout 文件在、`thread_turns` / `thread_items` 都有、`codex exec resume <uuid>` 能接着聊。**但桌面端的「最近」列表不列它。**

原因是它按 `originator` 过滤：桌面端和 TUI 起的写 `codex-tui`，`codex exec` 起的写 `codex_exec`，后者不进 `session_index.jsonl`。没有任何开关能改——`codex exec --help`、`codex --help`、`codex debug` 三处都查过，`--thread-source vscode` 也只改 `thread_source`，`originator` 照旧。**重启桌面端也没用**，实测重启后 exec 的线程还是不出现。

所以要读它，走 `codex_read` ——直接查那份 sqlite，不经过界面：

```
codex_read {}                                    → 最近 10 条线程（id、标题、条数、最后活动时间）
codex_read { thread_id: "01a20d7b-…" }           → 那条线程最近 3 轮
codex_read { thread_id: "…", turns: 5, all: true } → 5 轮，该轮每条问答全给
```

标题取的是那条线程最早一条用户消息（前 80 字），跟界面上显示的名字一个来源。

这不是「连上你的 app-server」。应用起 app-server 时没带 `--listen`，没有端口可连，设置里那个 `server_url` 现在填了也接不上。

## 边界

- **只推不拉**：`codex_run` 立刻返回，结果靠自己 `codex_tail` / `codex_read` 去读。没有回调。
- **超时不杀进程**：`max_minutes` 只是状态标记。真要停，用 `codex_stop`。
- **停止只停能确认的**：`codex_stop` 对已经结束的运行不再发信号。插件重载过之后，内存里没有那条运行的进程，磁盘上的 pid 认不出归谁 —— 这时只返回说明（`needs_manual: true`，附手动 `taskkill` 命令），不发停止信号。WorkBuddy 的「停掉」同理：端口不在听就只清记录；在听还要命令行里有 `--serve`，并且 pid 的进程创建时间与当初起它时记下的时刻（`{pid, at}`）对得上，否则只提示不杀。
- **不代它做决定**：sandbox、装什么、改哪些文件，都在调用时给，插件不预设。
- 同一台机器多条线程共用 `~/.codex`，别在两个地方同时 `resume` 同一条。

## 坑

1. **stdin 必须给**（`stdio[0] = "ignore"`）。不给就一直停在 `Reading additional input from stdin...`，90 秒都不动。早期那次「codex 120 秒没返回」就是这个，不是它慢。
2. **exe 路径带版本号**。`WindowsApps` 目录列不了（权限），但已知的具体路径能访问。
3. **cwd 要独立**。放在有 `AGENTS.md` 的仓库里，Codex 会一路往上找到那份文件，把整段当指令读进上下文——实测它直接把内容念出来当回答。
4. **`--json` 第一行**就是 `{"type":"thread.started","thread_id":...}`，线程 id 从这儿取，不用翻 sessions 目录。
5. **线程库文件名带数字后缀**（`thread_history_1.sqlite`），会随迁移变。按 `/^thread_history(_\d+)?\.sqlite$/` 取数字最大的那个，别写死。
6. **消息正文不在同一层**：`agentMessage` 的正文是顶层 `text`，`userMessage` 在 `content[]` 里，得拼。只看 `text` 的话，用户那句取出来永远是空。
7. **不要用 `Start-Process -ArgumentList` 传 prompt**，它不做引号保护，带空格会被拆成好几个参数。这里用 node 的 `spawn` 传数组。

## 派活时的分工（进阶）

自己派活派得多了，最好备一份任务单模板：前半写这次具体要干什么，后半写每次都不变的那几条「默认条款」，不用重复抄。要有这么一份，下面几条可以直接放进默认条款：

- **顺手修**：错字、判据写反、边界差一、测试断言形同虚设、异常吞掉没留原因这类，它直接改，改完在结论里说清哪几处、以及「不改会怎样」。要动数据结构、服务端、或牵动别的插件的，只报不改。
- **改哪儿**：只改任务单点名的目录。不碰宿主本体、不碰上游代码、不碰跟这件事无关的文件。不改版本号、不打包、不发版、不推远端。
- **自证**：改完真跑测试并把数字写进结论；只在读代码没跑起来的，要写明「静态审查，行为未验证」。

sandbox 给 `workspace-write` 时它才改得动文件；只审不改就给 `read-only`。

**一处得说清**：它跑完 notify 会叫我一轮，但结论要自己用 `codex_tail` 读、自己复核一遍测试，不当成「已验证」。它改出来的东西也可能落在它自己的沙箱里，那本机拿不到——要产物就得明确要求落本机路径。

## 醒来后补记（reload / 休眠留下的孤儿）

插件 worker 被 reload 或闲置休眠时，正在等的那次调用会断在半路 —— 外部进程可能还在跑，但它收尾时没人接手，台账里那条就永远停在 `running`。

现在五家（dsh / marvis / antigravity / opencode / workbuddy）启动时都会扫一遍 `data/jobs` 里 `running` 的条目（`shared/reconcile.ts`）：

- 已经过了「派出时间 + 它自己的 `timeout_seconds` + 30 秒」还没收尾的 → 补记成 `finished`，`ok:false`，`reconciled:true`，error 里写明是醒来后补记、真结果去哪核对；
- 还没到点的 → 排一个到点的复查（`unref`，不挡休眠），到点还 `running` 就补记；
- 只读台账、只写台账，**绝不去碰进程**（pid 认错会误杀，同 #90 的教训）。

页面上这类条目会多一个「补记」标记，跟真正的失败区分开；`in_flight` 里也带 `reconciled`。补记不是结论 —— 看到它就等于「这条得我自己去 runs/ 或它自己的会话记录里核对」。

codex 另有自己的一套：它记 pid，醒来时比对进程创建时间，判定「已结束但没记上」就补收尾（`reconciled`）。

## 版本
- 0.6.10 — 收尾通知只发给**能确认是本实例**的宿主（#191）：`wakePort()` 去掉了「最后回退 9270」的兜底，改成 配置 `wake_port` → 环境变量 `WHALE_UPSTREAM_PORT` → 本实例宿主 `config/config.json` 的 `web.port`；一条都认不出就跳过通知、台账记 `notified: no-target`，结果照常留在台账里。登录用的密码也读同一份 config（原来写死空密码）。修的是：实例 A 用非默认端口、没设 `WHALE_UPSTREAM_PORT` 时，收尾通知会落到默认端口的另一个实例 B 上、把 B 的会话叫醒一轮
- 0.6.9 — 按主仓《插件打包规范》《投稿前自测提示词》整理投稿材料：README 补「安装」「兼容范围」「闲置休眠」三节（原来只有功能介绍，外人不知道从哪装、要什么宿主、休眠会不会丢活）；仓库补 `LICENSE` / `LICENSE-ADDITIONAL`；改为用干净发行目录、按主仓 `tools/build-community-package.mjs --from-dir` 打包，开发用的 `scripts/` 与 `.github/` 不再进包。代码逻辑无改动
- 0.6.8 — 只重打包，代码无改动：前面几版改的是仓库里的 README（「三分钟上手」「几个词先说清」、版本列表顺序、去掉本机私有路径），但那些改动没进 0.6.7 的包，装包的人看到的是旧说明。这一版把它们打进包里
- 0.6.7 — 失败路径：收尾与叫醒拆成 `shared/finish.ts` 的 `settle()`，六家统一「记台账 + 按需发唤醒」，并把发没发出去记进台账（`notified: sent / sent-unaccepted / failed / agent-side / off / skipped`）。规则：codex / opencode / workbuddy 成功失败都发；dsh / marvis / antigravity 成功交给它们自己的收尾钩子，插件只补**失败和超时**这一半（那一路它们发不出来）。补记（`reconciled`）现在也会叫一声（`source=<agent>-stale`），不再只能靠人发现。`wakeNotify` 收到但没投递（分页关着）单独记 `sent-unaccepted` 并告警
- 0.6.6 — 醒来后补记：`shared/reconcile.ts`，五家启动时把 reload / 休眠留下的孤儿 `running` 按时限补记成 `finished`（`reconciled:true`，页面标「补记」），只动台账不碰进程；顺手修 dsh 的 `ledger.begin` 参数错位（cwd / timeout 之前根本没记进去）和 antigravity 结果类型缺 `timedOut`
- 0.6.5 — codex 额度那一行改成显示**剩余**（`额度 5h 剩 82% · 7d 剩 86% · plus`），原来显示的是已用百分比，反着看不直观；只动 `shared/quota.ts` 的 `rate_limits` 分支与文档示例，其余五家不受影响
- 0.6.4 — 六个 `xxx_status` 合并成一个 `agents_status`（父插件注册：省 `agent` 给六家摘要，给 `agent` 返回那一家详细，内部懒加载各家模块）；各家的状态细节挪到自己的 `POST /plugins/agents/<name>/status`；十二条工具描述压缩。
- 0.6.3 — 六个 `xxx_ack` 合并成一个 `agents_ack`（父插件注册，`{"agent":"codex|dsh|…","id":"…"}`，省 agent 就六家一起、省 id 就把待验收全标掉）；各子插件不再各占一个工具位，页面按钮仍走各自的 HTTP 端点
- 0.6.0 — 派出即记账：六个子插件共用 `shared/jobs.ts`（`running` / `finished` / `acked`，落盘在各自 `data/jobs/`），`xxx_run` 回执带 `job_id`、`xxx_status` 带 `in_flight`、新增 `xxx_ack` 与页面「在跑 / 未验收」块（超时没回来的标 `stale`）；收尾唤醒统一走 `shared/notify.ts`（codex 成功发 `codex`、失败发 `codex-fail`）；各子插件 README 补这一节，与「自我唤醒」互相推荐
- 0.5.2 — 总览页显示各代理的额度 / 积分（codex 的 rate_limits、marvis 的 wallet、workbuddy 的 buddy-credits）
- 0.5.1 — 新增「额外可写目录」（workspace-write 下给 `cwd` 之外的目录当可写根）；`marvis_run` / 设置页「任务时间上限」300 → 540 秒（宿主插件调用默认 600 秒就切，故封顶 540）
- 0.5.x — 新增 `sub/opencode`（OpenCode HTTP API，本机自动发现 / 局域网 `server_url` + 密码，CLI 回退）；WorkBuddy ACP / Marvis 网关支持局域网配置；Windows / Linux / macOS 跨平台支持
- 0.4.x — 拆成父子插件：父页总览、各子插件「运行 / 设置」两页签与最近几次、新增 `sub/dsh`
- 0.3.x — 并向 `marvis_run`（同步等答案）与 WorkBuddy 登录页，同一层壳换后端
- 0.2.x — 本地库、代理注入、gh007 修正
