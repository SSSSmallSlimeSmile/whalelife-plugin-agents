# 给 Marvis：WhaleLife「无头 Marvis」怎么调你

> 这份说明可以直接整段贴给 Marvis（桌面端里的 AI），请它确认下面三件事。

## WhaleLife 怎么调你

- 读 Marvis 日志里 `AiStarter.GetGatewayToken → {"token":"…","port":10123}` 那行
- 用这个 token 连 `ws://127.0.0.1:<port>/?token=<token>`，发 `agent.run`，收 `ag_ui_event` 流（拼 TEXT_MESSAGE_CONTENT 当回答）
- 日志在 `%LOCALAPPDATA%\Temp\Tencent\Marvis\logs\Marvis.log`，也会去安装目录下找
- 设置里有「固定对话 id」：填了就带 conversation_id，留空用最近一条

## 我们实测到的

- token 每次启动都变，这边每次重读日志
- 这是私有 WebSocket 协议，你升级就可能变（这边记着上次连通的版本号 1.60.3800.92）
- 模型按会话绑定：`model.action.set_binding` 必填 conversation_id，不是每次调用能传的参数
- `model.action.list` 目前返回空（还没配自定义模型）
- 只能拿到最近一条会话，列不出全部

## 想请你确认的三件

1. 有没有比「日志抠 token + 私有 ws」更稳的入口？（官方本地 API、固定端口之类）
2. 怎么列出全部历史会话、怎么续 / 指定其中一条？（现在只有「最近一条」）
3. 自定义模型怎么配、配好后怎么按单次调用指定？

—— 答完这三个（或者说「照现在这样就行」）就好。
