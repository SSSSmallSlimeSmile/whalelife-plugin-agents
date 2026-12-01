# 无头 Codex

让 Codex 在后台干活。不弹窗口、不抢焦点、不模拟键盘、不截图。

以前那一整套（`SetForegroundWindow` + `SendKeys` + 后台截屏确认）都是绕远路 ——
Codex 自带 `codex exec`，本来就是非交互入口。

## 五个工具

| 工具 | 危险 | 干什么 |
|---|---|---|
| `codex_status` | safe | 看 exe 找没找到、哪些在跑、最近几次结果 |
| `codex_run` | ask | 后台起一次，立刻返回，不等跑完 |
| `codex_tail` | safe | 读某次运行的事件流尾部（命令、改的文件、最后回答） |
| `codex_read` | safe | 读任意一条线程的问答；不带参数就列最近的线程 |
| `codex_stop` | ask | 停掉一次在跑的 |

`codex_run` 收 `prompt` / `sandbox` / `cwd` / `resume` / `model`。
`resume` 填一条线程 uuid 就能接着那条聊。

## 会话在哪，以及为什么界面里看不到

`~/.codex/sessions` 是共用的，`~/.codex/thread_history_*.sqlite` 也是共用的。
无头跑出来的线程数据齐全 —— rollout 文件在、`thread_turns` / `thread_items` 都有、
`codex exec resume <uuid>` 能接着聊。**但桌面端的「最近」列表不列它。**

原因是它按 `originator` 过滤：桌面端和 TUI 起的写 `codex-tui`，`codex exec` 起的写
`codex_exec`，后者不进 `session_index.jsonl`。没有任何开关能改 —— `codex exec --help`、
`codex --help`、`codex debug` 三处都查过，`--thread-source vscode` 也只改 `thread_source`，
`originator` 照旧。**重启桌面端也没用**，实测重启后 exec 的线程还是不出现。

所以要读它，走 `codex_read` —— 直接查那份 sqlite，不经过界面：

```
codex_read {}                                   → 最近 10 条线程（id、标题、条数、最后活动时间）
codex_read { thread_id: "01a20d7b-…" }          → 那条线程最近 3 轮：问了什么、答了什么、耗时
codex_read { thread_id: "…", turns: 5, all: true } → 5 轮，该轮的每条问答全给
```

标题取的是那条线程最早一条用户消息（前 80 字），跟界面上显示的名字一个来源。

这不是"连上你的 app-server"。应用起 app-server 时没带 `--listen`，没有端口可连，
设置里那个 `server_url` 现在填了也接不上。

## 坑

1. **stdin 必须给**（`stdio[0] = "ignore"`）。不给就一直停在
   `Reading additional input from stdin...`，90 秒都不动。早期那次
   "codex 120 秒没返回"就是这个，不是它慢。
2. **exe 路径带版本号**（26.1117 → 26.1120）。写死会烂，从
   `Get-AppxPackage` 拿 `InstallLocation`，升级自动跟上。
   `WindowsApps` 目录列不了（权限），但已知的具体路径能访问。
3. **cwd 要独立**。放在有 `AGENTS.md` 的仓库里，Codex 会一路往上找到那份文件，
   把整段当指令读进上下文 —— 实测它直接把内容念出来当回答。
4. **`--json` 第一行**就是 `{"type":"thread.started","thread_id":...}`，
   线程 id 从这儿取，不用翻 sessions 目录。
5. **线程库文件名带数字后缀**（`thread_history_1.sqlite`），会随迁移变。按
   `/^thread_history(_\d+)?\.sqlite$/` 取数字最大的那个，别写死。
6. **消息正文不在同一层**：`agentMessage` 的正文是顶层 `text`，`userMessage` 在
   `content[]` 里，得拼。只看 `text` 的话，用户那句取出来永远是空。
7. **不要用 `Start-Process -ArgumentList` 传 prompt**，它不做引号保护，
   带空格的话会被拆成好几个参数。这里用 node 的 `spawn` 传数组。

## 已验证 / 未验证

已验证：

- `codex_run` 起后台 → 4 秒完成，`thread_id`、答案、事件流都拿到了
- `resume` 接一条已有 uuid 的完整往返：同一线程第二问答对了上一轮的答案
- `codex_read` 列最近线程（6 条，标题和最后活动时间都对）、读指定线程最近两轮
  （问和答都取到了）、不存在的 uuid 明确报错
- `codex_status` / `codex_tail` 读文件、`codex_stop` 按 pid 停

未验证：

- `codex_read` 在本插件以外的线程上没试过（只读了本机这台 Codex 的库）
- `server_url` 接自建的 app-server（要自己起一个带 `--listen` 的才能试）
- 超时杀进程（`max_minutes` 只是状态里标出来，不会自动杀）

## 怎么派活

任务单照 `C:\Users\SmallSlimeSmile\Desktop\Patch\给前辈-任务单模板.md` 那份填。前一节按具体任务写，
后面那节「默认条款」每份都适用，不用重复：

- **顺手修**：错字、判据写反、边界差一、测试断言形同虚设、异常吞掉没留原因这类，它直接改，
  改完在结论里说清哪几处、以及「不改会怎样」。要动数据结构、服务端、或牵动别的插件的，只报不改。
- **改哪儿**：只改任务单点名的目录。不碰日常版安装目录 `K:\WhaleLife\whalelife`、不碰上游 `K:\WhaleLifeUpstream`、
  不碰宿主 `core/` 里跟这件事无关的文件。不改版本号、不打包、不发版、不推远端。
- **自证**：改完真跑测试并把数字写进结论；只在读代码没跑起来的，要写明「静态审查，行为未验证」。

派活的 sandbox 给 `workspace-write` 时它才改得动文件；只审不改就给 `read-only`。
它跑完 notify 会叫我一轮，但结论还是自己用 `codex_tail` 读、自己复核一遍测试，不当成「已验证」。
