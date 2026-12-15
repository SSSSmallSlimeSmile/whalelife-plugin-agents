# 给 WorkBuddy：把登录态交给 WhaleLife「无头 WorkBuddy」

> 这份说明可以直接整段贴给 WorkBuddy（桌面端里的 AI）。请 WorkBuddy 按它写一个自己的插件 / 工具，把 token 交出来。

## 现在卡在哪

WhaleLife 有个「无头代理 · WorkBuddy」子插件，走 `codebuddy -p` 命令行调 WorkBuddy。现在跑起来只回一句：

```
Authentication required. Please use /login command to sign in to your account
```

原因：无头 CLI 不认桌面端的登录态。桌面端把登录态放在 `~/.workbuddy/auth/workbuddy-desktop.info`，里面的 `accessToken` 是加密信封；CLI 默认又不去读那个路径（它默认读 `~/Data/Public/auth/workbuddy-desktop.info`）。

5.13.1 的 CLI 有一个现成的门：**环境变量 `CODEBUDDY_AUTH_TOKEN`**（Bearer token 明文）。设了它，`codebuddy -p …` 就能跑。另外中国版端点要 `CODEBUDDY_INTERNET_ENVIRONMENT=internal`。

所以想请 WorkBuddy 这边写一个**自己的插件**（定时脚本、工具都行）：在你登录着的时候，把当前登录态的 accessToken 明文写到约定的文件里。WhaleLife 那边每次调用前都会去读它。

## 约定：写到这个文件

```
C:\Users\<用户名>\.workbuddy\whalelife-token.json
```

内容是一个 JSON：

```json
{
  "authToken": "<明文 accessToken，不用带 Bearer 前缀>",
  "updatedAt": "2026-12-15T23:30:00+08:00"
}
```

- `authToken` 必须有；其余字段可选（`updatedAt`、`expiresAt`、`account` 都行，WhaleLife 会忽略不认识的）。
- token 会过期/刷新的话，**刷新之后请把文件重写一遍**（同一个路径覆盖即可）。
- 这是私密凭据：写在当前用户目录，不要进共享目录，不要打印到日志或聊天里。
- 写完不用重启什么，WhaleLife 每次调用前都会重新读这个文件。

## WhaleLife 那边会怎么用

- 每次 `probe` / 调用前：读 `~/.workbuddy/whalelife-token.json` → 取 `authToken` → 设为环境变量 `CODEBUDDY_AUTH_TOKEN` 传给 `codebuddy -p <prompt> --output-format text`。
- 自动带上 `CODEBUDDY_INTERNET_ENVIRONMENT=internal`（中国版端点）。
- 文件不在或 token 失效 → 页面会报「还没拿到 token」或「token 没被认」。

## 给 WorkBuddy 要确认的三件事

1. 你的插件 / 工具能不能读到当前登录态的 accessToken 明文？（它在你自己的进程里，或者由你解开那份加密的 .info。）
2. 什么时机写文件：登录完成时？每次对话前？定时刷新？
3. token 多久过期？过期时怎么拿到新的、怎么触发重写？

—— 做得到，就按上面约定写；做不到，请直接说明卡在哪一步。
