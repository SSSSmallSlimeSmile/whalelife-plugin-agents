/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { workbuddyStatus, workbuddyProbe, normalizeWorkBuddy as normalize } from "./workbuddy.ts";
import type { WorkBuddyConfig as Config } from "./workbuddy.ts";
import { workbuddyServeStart, workbuddyServeStatus, workbuddyServeStop, workbuddyWebUiBuilt } from "./workbuddy-serve.ts";
import { workbuddyAcpRun, workbuddyAcpSessions, workbuddyAcpReady } from "./workbuddy-acp.ts";
import { makeJobs } from "../../shared/jobs.ts";
import { notifyJob, settle } from "../../shared/finish.ts";
import { reconcileJobs } from "../../shared/reconcile.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");

/** 同步等结果的派活起手写一条临时登记，结束删掉。thinking-space 的状态记录读这个目录。 */
const LIVE = join(DATA, "live");
let liveSeq = 0;
async function liveBegin(kind: string, title: string): Promise<string> {
  const id = kind + "-" + Date.now() + "-" + ++liveSeq;
  try {
    await mkdir(LIVE, { recursive: true });
    await writeFile(join(LIVE, id + ".json"), JSON.stringify({ id, kind, title: String(title ?? "").slice(0, 120), started: Date.now() }), "utf8");
  } catch { /* 登记不上不影响干活 */ }
  return id;
}
async function liveEnd(id: string) {
  try { await rm(join(LIVE, id + ".json"), { force: true }); } catch { /* 同上 */ }
}

const RUNS = join(DATA, "runs");
const RUN_KEEP = 30;
function runId(t: number): string {
  const d = new Date(t);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}
/** 记一条运行记录到 data/runs/<id>.json，只留最近 RUN_KEEP 条。记不上不影响这次结果。 */
async function recordRun(prompt: string, r: any, started: number) {
  const ended = Date.now();
  const rec: any = {
    id: runId(started),
    started,
    ended,
    seconds: Number(((ended - started) / 1000).toFixed(1)),
    ok: !!r?.ok,
    prompt: String(prompt ?? "").slice(0, 500),
    text: String(r?.text ?? r?.answer ?? "").slice(0, 2000),
    error: r?.ok ? undefined : String(r?.error ?? "").slice(0, 500),
    conversation_id: r?.conversation_id ?? undefined,
    session_id: r?.session_id ?? undefined,
  };
  try {
    await mkdir(RUNS, { recursive: true });
    await writeFile(join(RUNS, rec.id + ".json"), JSON.stringify(rec, null, 2), "utf8");
    const names = (await readdir(RUNS)).filter((n) => n.endsWith(".json")).sort();
    for (const n of names.slice(0, Math.max(0, names.length - RUN_KEEP))) await rm(join(RUNS, n), { force: true });
  } catch { /* 记不上不影响这次结果 */ }
}
async function listRuns(limit: number): Promise<any[]> {
  const out: any[] = [];
  try {
    const names = (await readdir(RUNS)).filter((n) => n.endsWith(".json")).sort().reverse().slice(0, limit);
    for (const n of names) {
      try { out.push(JSON.parse(await readFile(join(RUNS, n), "utf8"))); } catch { /* 坏一条跳过 */ }
    }
  } catch { /* 还没跑过 */ }
  return out;
}

/** 派一句给 WorkBuddy。网关在跑时走 ACP 会话（拿得到 session_id、可续聊）；网关不在时退回 CLI -p。 */
async function workbuddyRun(cfg: Config, prompt: string, sessionId?: string): Promise<any> {
  const remote = !!cfg.acp_url;
  const acp = await workbuddyAcpReady(cfg);
  if (sessionId) {
    if (!acp.ok) return { ok: false, error: "要续聊得走 ACP，但网关没起来：" + (acp.error || "") + "（在「运行」页点「起登录页」或在设置里填局域网 ACP 地址/密码）" };
    return await workbuddyAcpRun(cfg, prompt, { sessionId, cwd: cfg.cwd || undefined });
  }
  if (acp.ok) {
    const r = await workbuddyAcpRun(cfg, prompt, { cwd: cfg.cwd || undefined });
    if (r.ok || remote) return r;
    // 网关在但 ACP 半路失败：退回 -p 再试一次，省得整次派活白费
  }
  if (remote) return { ok: false, error: "局域网/指定 ACP 网关不可用：" + (acp.error || "未知原因") };
  return await workbuddyProbe(cfg, prompt);
}

const ledger = makeJobs(join(DATA, "jobs"));

export async function apply(ctx: Context) {
  let cfg: Config = normalize(null);
  const reload = async () => {
    try {
      cfg = normalize(await ctx.config.read<Partial<Config>>("config.json"));
    } catch {
      cfg = normalize(null);
    }
  };
  await reload();
  // 上一任 worker 没来得及收尾的 running：醒来按时限补记（只写台账，不碰进程）。
  reconcileJobs({ ledger, label: "无头 WorkBuddy", logger: ctx.logger, onSettled: (id) => notifyJob(ledger, id, { agent: "workbuddy-stale", cfg, logger: ctx.logger, label: "无头 WorkBuddy 补记" }) });

  ctx.tools.register({
    name: "workbuddy_run",
    description:
      "让 WorkBuddy（腾讯 CodeBuddy CLI）干活，同步等结果。网关在跑时走 ACP，传 session_id 可续聊。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        session_id: { type: "string", description: "接一条已有会话（上次回执里的 session_id），省略则新开" },
      },
      required: ["prompt"],
    },
    danger: "ask",
    run: async (args: any) => {
      await reload();
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) return JSON.stringify({ ok: false, error: "prompt 不能为空" });
      const sessionId = typeof args?.session_id === "string" && args.session_id.trim() ? args.session_id.trim() : "";
      const t0 = Date.now();
      const jobId = runId(t0);
      // 派出即记账：插件 reload、掉通知都不丢，醒来一看就知道这条还没收尾。
      await ledger.begin(jobId, prompt, { session_id: sessionId || undefined });
      const live = await liveBegin("workbuddy", prompt);
      try {
        const r: any = await workbuddyRun(cfg, prompt, sessionId);
        await recordRun(prompt, r, t0);
        await settle(ledger, jobId, r, { session_id: r?.session_id }, { agent: "workbuddy", cfg, logger: ctx.logger, label: "无头 WorkBuddy", always: true });
        if (r.ok && r.version && r.version !== cfg.version_seen) {
          cfg = { ...cfg, version_seen: r.version };
          try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响 */ }
        }
        return JSON.stringify({ ...r, job_id: jobId });
      } catch (error: any) {
        await settle(ledger, jobId, { ok: false, error: error?.message ?? String(error) }, {}, { agent: "workbuddy", cfg, logger: ctx.logger, label: "无头 WorkBuddy", always: true });
        throw error;
      } finally { await liveEnd(live); }
    },
  });

  ctx.web.api("/plugins/agents/workbuddy/status", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      const st: any = await workbuddyStatus(cfg);
      body = { ...st, acp: await workbuddyAcpReady(cfg), in_flight: await ledger.inFlight() };
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/workbuddy/jobs", async (_req: any, res: any) => {
    const now = Date.now();
    const jobs = await ledger.list();
    const body = {
      ok: true,
      in_flight: await ledger.inFlight(now),
      items: jobs.slice(0, 12).map((j) => ledger.view(j, now)),
    };
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/workbuddy/jobs/ack", async (req: any, res: any) => {
    const reply2 = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.trim() ? JSON.parse(raw) : {};
      const id = typeof body?.id === "string" && body.id.trim() ? body.id.trim() : "";
      const done = await ledger.ack(id || undefined);
      return reply2(200, { ok: true, acked: done, count: done.length });
    } catch (error: any) {
      return reply2(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/workbuddy/save", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const patch = raw.trim() ? JSON.parse(raw) : {};
      const merged = normalize({ ...cfg, ...patch });
      await ctx.config.save("config.json", merged);
      cfg = merged;
      return reply(200, { ok: true, ...merged });
    } catch (error: any) {
      return reply(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/workbuddy/", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      await reload();
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.trim() ? JSON.parse(raw) : {};
      const action = String(body?.action ?? "status");
      if (action === "status") {
        const st: any = await workbuddyStatus(cfg);
        return reply(200, { ...st, acp: await workbuddyAcpReady(cfg) });
      }
      if (action === "probe") {
        const prompt = String(body?.prompt ?? "回答两个字：收到").slice(0, 2000);
        const sid = typeof body?.session_id === "string" && body.session_id.trim() ? body.session_id.trim() : "";
        const t0 = Date.now();
        const jobId = runId(t0);
        await ledger.begin(jobId, prompt, { session_id: sid || undefined });
        const live = await liveBegin("workbuddy", prompt);
        let r: any;
        try {
          r = await workbuddyRun(cfg, prompt, sid);
        } catch (error: any) {
          await settle(ledger, jobId, { ok: false, error: error?.message ?? String(error) }, {}, { agent: "workbuddy", cfg, logger: ctx.logger, label: "无头 WorkBuddy", always: true });
          throw error;
        } finally { await liveEnd(live); }
        await recordRun(prompt, r, t0);
        await settle(ledger, jobId, r, { session_id: r?.session_id }, { agent: "workbuddy", cfg, logger: ctx.logger, label: "无头 WorkBuddy", always: true });
        if (r.ok && r.version && r.version !== cfg.version_seen) {
          cfg = { ...cfg, version_seen: r.version };
          try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响 */ }
        }
        return reply(200, { ...r, job_id: jobId });
      }
      if (action === "sessions") {
        return reply(200, await workbuddyAcpSessions(cfg, 20));
      }
      if (action === "login") {
        const info = await workbuddyServeStart(cfg, DATA, cfg.port || 8765);
        // 网关起来了不等于登录页能开：lite 包没有 web-ui，点开只有一句提示。
        // 探一眼，把「链接是死的」直接说在页面上，别让人以为是起服务失败。
        let web_ui: boolean | undefined;
        let warning: string | undefined;
        if (info.ok && info.url) {
          const probe = await workbuddyWebUiBuilt(info.url, info.password);
          web_ui = probe.built;
          if (!probe.built) warning = probe.note;
        }
        return reply(info.ok ? 200 : 502, { ...info, web_ui, warning });
      }
      if (action === "serve") {
        return reply(200, await workbuddyServeStatus(DATA, cfg.port || 8765));
      }
      if (action === "servestop") {
        return reply(200, await workbuddyServeStop(DATA, cfg.port || 8765));
      }
      return reply(400, { ok: false, error: "action 只能是 status / probe / login" });
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/workbuddy/runs", async (_req: any, res: any) => {
    const items = await listRuns(12);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, items }));
  });

  ctx.web.page(
    "/plugins/agents/workbuddy/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      let readme = "";
      try {
        readme = await readFile(join(HERE, "README.md"), "utf8");
      } catch {
        readme = "（sub/workbuddy/README.md 缺失）";
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 WorkBuddy</title><link rel="stylesheet" href="/ui/styles.css">
<style>
.md-view{margin-top:8px;max-height:560px;overflow:auto;border:1px solid rgba(127,127,127,.25);border-radius:6px;padding:12px 16px;font-size:13px;line-height:1.75}
.md-view h1{font-size:18px;margin:0 0 8px}
.md-view h2{font-size:15px;margin:16px 0 6px;padding-bottom:4px;border-bottom:1px solid rgba(127,127,127,.2)}
.md-view h3{font-size:14px;margin:12px 0 4px}
.md-view p{margin:6px 0}
.md-view ul,.md-view ol{margin:6px 0;padding-left:22px}
.md-view li{margin:2px 0}
.md-view code{font-family:ui-monospace,Consolas,monospace;font-size:12px;background:rgba(127,127,127,.14);padding:1px 4px;border-radius:4px}
.md-view pre.md-code{margin:8px 0;padding:10px 12px;overflow:auto;background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.2);border-radius:6px}
.md-view pre.md-code code{background:none;padding:0;white-space:pre}
.md-view blockquote{margin:8px 0;padding:4px 12px;border-left:3px solid rgba(127,127,127,.35);opacity:.88}
.md-view hr{border:0;border-top:1px solid rgba(127,127,127,.25);margin:12px 0}
.md-view a{color:var(--accent,#6158d9)}
details.md-raw{margin-top:10px}
details.md-raw summary{cursor:pointer;font-size:12px;opacity:.7}

/* ——— 统一排版（无头代理一家子） ——— */
.panel-body .hint{display:block}
.panel-body fieldset{border:1px solid var(--line,#e3e6ef);border-radius:12px;padding:4px 16px 15px;margin:0 0 14px;min-inline-size:0;background:var(--surface,#fff);box-shadow:0 1px 2px rgba(16,24,40,.04)}
.panel-body fieldset>legend{padding:0 8px;font-size:12.5px;font-weight:600;color:var(--text,#2b2f3a)}
.panel-body fieldset>label{display:block;margin:12px 0 5px;font-size:12.5px;color:var(--muted,#6b7181)}
.panel-body fieldset>label:first-of-type{margin-top:10px}
.panel-body fieldset>input[type=text],.panel-body fieldset>input[type=password],.panel-body fieldset>input[type=number],.panel-body fieldset>input[type=url],.panel-body fieldset>select,.panel-body fieldset>textarea{display:block;width:100%;box-sizing:border-box}
.panel-body fieldset>textarea{min-height:64px}
.panel-body fieldset>p,.panel-body fieldset>.hint{display:block;margin:8px 0 0;font-size:12px;line-height:1.7;color:var(--muted,#6b7181)}
.panel-body fieldset>.hint code,.panel-body .howto code{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;background:rgba(127,127,127,.12);padding:1px 5px;border-radius:4px}
.panel-body fieldset>button,.panel-body fieldset>.row{margin-top:10px}
.panel-body .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.panel-body .row>div{flex:1 1 180px;min-width:0}
.panel-body .row label{display:block;margin:0 0 4px;font-size:12.5px;color:var(--muted,#6b7181)}
.panel-body .row input,.panel-body .row select,.panel-body .row textarea{width:100%;box-sizing:border-box}
.panel-body button:not(.tab):not(.btn){display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--line,#dfe2eb);background:#fff;border-radius:8px;padding:7px 13px;font-size:13px;font-weight:500;color:var(--text,#2b2f3a);white-space:nowrap;cursor:pointer;transition:background .15s}
.panel-body button:not(.tab):not(.btn):hover{background:#f6f6fb}
.panel-body button:not(.tab):not(.btn):disabled{opacity:.45;cursor:not-allowed}
.howto{margin:8px 0 0;font-size:12.5px;line-height:1.8;color:var(--muted,#6b7181)}
</style></head><body>
<div class="panel">
<div class="panel-header">
  <div class="tabs" id="tabs">
    <button class="tab active" data-pg="run">运行</button>
    <button class="tab" data-pg="setup">设置</button>
    <button class="tab" data-pg="doc">接入说明</button>
  </div>
  <span id="msg"></span>
</div>
<div class="panel-body">
<section class="pg" id="pg-run">
  <fieldset><legend>WorkBuddy（CodeBuddy CLI）</legend>
    <p class="hint">腾讯那个桌面 agent 自带的官方 CLI。<code>-p</code> 一句一问、标准事件流，用自己账号的额度。比 Marvis 那条抠 token 走私有 WebSocket 的路稳。</p>
    <p class="hint" id="wbinfo">读取中…</p>
    <div class="row">
      <div><button id="wblogin" type="button">起登录页</button></div>
      <div><button id="wbstop" type="button">停掉</button></div>
      <div><button id="wbcheck" type="button">查一次</button></div>
    </div>
    <p class="hint">登录态由 CLI 自己存（走过一次 ACP authenticate 后 <code>-p</code> 就能用）。失效时可在「设置」手填 token，或重走一次 ACP 登录。这版 CLI 是 lite 包、没带网页界面，「起登录页」起的是网关本身，点开的页面只有一句「Web UI is not built」——派活不走它。</p>
    <div id="wburl" class="hint"></div>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="wbprompt" type="text" placeholder="比如：用一句话说明什么是哈希表">
    <button id="wbprobe" type="button">发</button>
    <div id="wbout" class="hint"></div>
  </fieldset>
  <fieldset><legend>会话（ACP，能续聊）</legend>
    <label for="wbsess">续聊会话 id（留空新开）</label>
    <input id="wbsess" type="text" placeholder="留空新开；填上次回执里的会话 id 就接着聊">
    <div class="row">
      <div><button id="wbsessions" type="button">列出会话</button></div>
      <div><select id="wbsesslist"><option value="">— 先点「列出会话」 —</option></select></div>
    </div>
    <p class="hint">网关（--serve）在跑时才会话 id；网关没起时「发」自动退回 <code>-p</code>，那一句就没有会话 id。</p>
  </fieldset>
  <fieldset><legend>在跑 / 未验收</legend>
    <div id="wbjobs" class="hint">读取中…</div>
    <button id="wbackall" type="button">全部标已验收</button>
    <p class="hint">一条活从派出到验收之间都挂在这儿：<code>running</code> 是派出还没结果（插件 reload 过、通知丢了也会留在这一档），<code>finished</code> 是跑完等你验。超时没回来那条会标出来。</p>
  </fieldset>
  <fieldset><legend>最近几次</legend>
    <div id="runs" class="hint">读取中…</div>
  </fieldset>
</section>
<section class="pg" id="pg-setup" hidden>
  <fieldset><legend>WorkBuddy</legend>
    <label for="wbhome">安装根目录</label>
    <input id="wbhome" type="text" value="${esc(cfg.home)}" placeholder="留空自动查找（Windows 如 D:\\WorkBuddy；Linux/macOS 查常见目录）">
    <p class="hint">下面按版本号分子目录，自动取最新那个；它升级换了版本号也能跟上。</p>
    <label for="wbnode">node 可执行文件（留空自动扫）</label>
    <input id="wbnode" type="text" value="${esc(cfg.node_exe)}" placeholder="留空从 ~/.workbuddy/binaries/node/versions、PATH 或宿主 node 找">
    <label for="wbcli">CLI 入口（留空自动扫）</label>
    <input id="wbcli" type="text" value="${esc(cfg.cli_js)}" placeholder="留空从 <安装根>/versions/*/resources/app.asar.unpacked/cli/bin/codebuddy 找">
    <label for="wbcwd">工作目录（会话 cwd，留空用宿主进程当前目录）</label>
    <input id="wbcwd" type="text" value="${esc(cfg.cwd)}" placeholder="留空 = 宿主进程的当前目录">
    <div class="row">
      <div><label for="wbport">登录页端口</label><input id="wbport" type="number" min="1024" max="65535" value="${cfg.port}"></div>
    </div>
    <p class="hint">上次验通的版本：${esc(cfg.version_seen || "（还没连过）")}。对不上说明它升级过。</p>
  </fieldset>
  <fieldset><legend>Token</legend>
    <label for="wbtoken">手填 token（可留空）</label>
    <input id="wbtoken" type="password" value="${esc(cfg.auth_token)}" placeholder="留着空就读下面的 token 文件">
    <label for="wbtokenfile">token 文件（WorkBuddy 插件写到这里）</label>
    <input id="wbtokenfile" type="text" value="${esc(cfg.token_file)}" placeholder="留空用 ~/.workbuddy/whalelife-token.json">
    <p class="hint">「接入说明」页签里有整段说明，喂给 WorkBuddy 让它自己写一个插件，把 token 写到这个文件。手填的优先级更高。</p>
  </fieldset>
  <fieldset><legend>局域网 ACP 网关（可选）</legend>
    <label for="wbacpurl">ACP 网关地址</label>
    <input id="wbacpurl" type="text" value="${esc(cfg.acp_url)}" placeholder="留空用本机 127.0.0.1:port；局域网示例 http://192.168.1.11:8765">
    <label for="wbacppass">ACP 网关密码</label>
    <input id="wbacppass" type="password" value="${esc(cfg.gateway_password)}" placeholder="留空读本机 ~/.codebuddy/settings.json 的 gateway.password">
    <p class="hint">在运行 WorkBuddy 的机器上用 <code>codebuddy --serve --host 0.0.0.0 --port 8765</code>（或对应版本的 serve 命令）把网关开到局域网；在 WL 容器/其他机器上填这里的地址和网关密码，就能走 ACP 派活、续聊、列会话，不要求本机装 node/CLI。显式填了 acp_url 但网关不通时不会退回本机 -p。</p>
  </fieldset>
  <button id="save">保存</button>
</section>
<section class="pg" id="pg-doc" hidden>
  <fieldset><legend>接入说明（喂给 WorkBuddy 用）</legend>
    <p class="hint">这是给 WorkBuddy 对齐用的接入说明：我们怎么调它、实测到什么、请它确认什么。复制下面整段，贴到你问 WorkBuddy 的对话框里。</p>
    <div class="row"><div><button id="docCopy" type="button">复制全文</button></div><span id="docMsg" class="hint"></span></div>
    <div id="docview" class="md-view"></div>
    <details class="md-raw"><summary>看原文（Markdown）</summary><pre id="readmetext" style="white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6;max-height:520px;overflow:auto;border:1px solid rgba(127,127,127,.25);border-radius:6px;padding:10px;margin-top:8px">${esc(readme)}</pre></details>
  </fieldset>
</section>
</div>
</div>
<script>
const $=(id)=>document.getElementById(id);
const msg=(t,c)=>{const el=$("msg");el.textContent=t;el.style.color=c||"#0a6";setTimeout(()=>{if(el.textContent===t)el.textContent="";},3000);};
const esc=(s)=>String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
document.querySelectorAll(".tab").forEach(b=>b.onclick=()=>{
  document.querySelectorAll(".tab").forEach(x=>x.classList.toggle("active",x===b));
  document.querySelectorAll(".pg").forEach(s=>s.hidden=(s.id!=="pg-"+b.dataset.pg));
});
$("save").onclick=async()=>{
  const body={home:$("wbhome").value,node_exe:$("wbnode").value,cli_js:$("wbcli").value,port:Number($("wbport").value),auth_token:$("wbtoken").value,token_file:$("wbtokenfile").value,cwd:$("wbcwd").value,acp_url:$("wbacpurl").value,gateway_password:$("wbacppass").value};
  $("save").disabled=true;
  try{
    const r=await fetch("/plugins/agents/workbuddy/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    j.ok?msg("已保存"):msg("保存失败："+(j.error||"未知"),"#c00");
  }catch(e){msg("保存失败："+e,"#c00");}
  finally{$("save").disabled=false;}
};
const wbpost=async(b)=>{const r=await fetch("/plugins/agents/workbuddy/",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});return await r.json();};
const wbshow=(t)=>{const el=$("wbout");if(el)el.textContent=t;};
async function wbload(){
  const el=$("wbinfo");if(!el)return;el.textContent="读取中…";
  try{
    const j=await wbpost({action:"status"});
    if(j.acp&&j.acp.ok){
      el.textContent="ACP 网关在线"+(j.acp.pid?"（pid "+j.acp.pid+"）":"")
        +(j.found?" · 本地 CLI "+(j.cli_version||j.version||"?"):" · 远程模式（无需本机 CLI）")
        +(j.token&&j.token.found?" · token 有了（"+(j.token.source==="config"?"手填":"文件")+"）":"");
      return;
    }
    if(!j.ok||!j.found){el.textContent="读不到："+(j.error||"没找到")+(j.acp&&!j.acp.ok?" · ACP："+(j.acp.error||"未就绪"):"");return;}
    el.textContent="CLI "+(j.cli_version||j.version||"?")
      +(j.token&&j.token.found?(" · token 有了（"+(j.token.source==="config"?"手填":"文件")+"）"):" · 还没拿到 token")
      +(j.version_changed?" · 它从 "+j.version_changed.from+" 变成了 "+j.version_changed.to:"");
  }catch(e){el.textContent="读不到："+e;}
}
if($("wbcheck"))$("wbcheck").onclick=wbload;
const wbshowUrl=(j)=>{
  const box=$("wburl");if(!box)return;
  if(!j||!j.url){box.innerHTML=j&&j.error?("起不来："+j.error):"登录页没在跑。";return;}
  if(j.web_ui===false){
    box.innerHTML="网关起来了（端口 "+j.port+"，密码 <code>"+(j.password||"?")+"</code>），但这版 CLI 没打包网页界面，那个链接点开只有一句「Web UI is not built」，别去试。"
      +"<br>"+(j.warning||"")
      +"<br>派活不用它：直接点下面的「发」，走 CLI 自己的登录态。";
    return;
  }
  box.innerHTML="登录页：<a href='"+j.url+"' target='_blank' rel='noreferrer'>"+j.url.replace(/[?]password=.*/,"?password=…")+"</a>"
    +"<br>密码 <code>"+(j.password||"?")+"</code>（链接里已经带了，一般不用手抄）"
    +"<br>登录完回来点「试一句」。";
};
if($("wblogin"))$("wblogin").onclick=async()=>{
  $("wblogin").disabled=true;wbshow("起服务…（最多二十来秒）");
  try{const j=await wbpost({action:"login"});wbshow(j.ok?"登录页起来了，地址在下面。":"失败："+(j.error||"未知"));wbshowUrl(j);}
  catch(e){wbshow("失败："+e);}finally{$("wblogin").disabled=false;}
};
if($("wbstop"))$("wbstop").onclick=async()=>{
  $("wbstop").disabled=true;
  try{const j=await wbpost({action:"servestop"});wbshow(j.note||(j.ok?"停了":"没停"));wbshowUrl(null);}
  catch(e){wbshow("失败："+e);}finally{$("wbstop").disabled=false;}
};
if($("wbprobe"))$("wbprobe").onclick=async()=>{
  const p=$("wbprompt").value.trim();if(!p){wbshow("先写一句");return;}
  $("wbprobe").disabled=true;wbshow("等它说…（最多两分钟）");
  try{
    const j=await wbpost({action:"probe",prompt:p,session_id:($("wbsess").value||"").trim()||undefined});
    wbshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+(j.text||"")+(j.session_id?"\\n会话 "+j.session_id+(j.resumed?"（续聊）":""):"")):("失败："+(j.error||"未知")));
    if(j.session_id)$("wbsess").value=j.session_id;
  }
  catch(e){wbshow("失败："+e);}finally{$("wbprobe").disabled=false;}
  wbload(); wbRuns(); wbJobs();
};
if($("wbsessions"))$("wbsessions").onclick=async()=>{
  const sel=$("wbsesslist");sel.innerHTML="<option value=''>读取中…</option>";
  try{
    const j=await wbpost({action:"sessions"});
    if(!j.ok){sel.innerHTML="<option value=''>读不到："+esc(j.error||"未知")+"</option>";return;}
    if(!j.items.length){sel.innerHTML="<option value=''>还没有会话</option>";return;}
    sel.innerHTML="<option value=''>— 选一个会话填进去 —</option>"+j.items.map(s=>"<option value='"+esc(s.id)+"'>"+esc(s.name||"(无名)")+" · "+s.messageCount+" 条 · "+esc(s.when||"")+"</option>").join("");
  }catch(e){sel.innerHTML="<option value=''>读不到："+e+"</option>";}
};
if($("wbsesslist"))$("wbsesslist").onchange=()=>{const v=$("wbsesslist").value;if(v){$("wbsess").value=v;wbshow("已填会话 id，直接点「发」就接着聊");}};
async function wbRuns(){
  const box=$("runs");
  try{
    const r=await fetch("/plugins/agents/workbuddy/runs",{method:"POST"});
    const j=await r.json();
    if(!j.ok){box.textContent="读取失败";return;}
    if(!j.items.length){box.textContent="还没有跑过。";return;}
    box.innerHTML=j.items.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+(x.ok?"完成":"失败")+' · '+x.seconds+' 秒'+(x.session_id?' · 会话 '+esc(String(x.session_id).slice(0,18))+' <button class="wbsesspick" data-sid="'+esc(x.session_id)+'" type="button">用这条续聊</button>':"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'+(x.text?'<div style="margin-top:4px">'+esc(String(x.text).slice(0,300))+'</div>':"")+(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,300))+'</div>':"")+'</div>').join("");
    box.querySelectorAll(".wbsesspick").forEach(b=>b.onclick=()=>{$("wbsess").value=b.dataset.sid;wbshow("已填会话 id，直接点「发」就接着聊");});
  }catch(e){box.textContent="读取失败："+e;}
}
function mdRender(src){
  const esc=(s)=>String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const inline=(t)=>esc(t)
    .replace(/\`([^\`]+)\`/g,"<code>$1</code>")
    .replace(/\\*\\*([^*]+)\\*\\*/g,"<strong>$1</strong>")
    .replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g,'<a href="$2" target="_blank" rel="noopener">$1</a>');
  const lines=String(src||"").replace(/\\r\\n?/g,"\\n").split("\\n");
  const out=[]; let i=0; let inCode=false; let code=[];
  while(i<lines.length){
    const l=lines[i];
    if(/^\`\`\`/.test(l)){
      if(!inCode){ inCode=true; code=[]; }
      else { inCode=false; out.push('<pre class="md-code"><code>'+esc(code.join("\\n"))+'</code></pre>'); }
      i++; continue;
    }
    if(inCode){ code.push(l); i++; continue; }
    if(/^#{1,6}\\s/.test(l)){ const n=l.match(/^#+/)[0].length; out.push("<h"+n+">"+inline(l.replace(/^#+\\s*/,""))+"</h"+n+">"); i++; continue; }
    if(/^\\s*[-*]\\s+/.test(l)){ const items=[]; while(i<lines.length&&/^\\s*[-*]\\s+/.test(lines[i])){ items.push("<li>"+inline(lines[i].replace(/^\\s*[-*]\\s+/,""))+"</li>"); i++; } out.push("<ul>"+items.join("")+"</ul>"); continue; }
    if(/^\\s*\\d+\\.\\s+/.test(l)){ const items=[]; while(i<lines.length&&/^\\s*\\d+\\.\\s+/.test(lines[i])){ items.push("<li>"+inline(lines[i].replace(/^\\s*\\d+\\.\\s+/,""))+"</li>"); i++; } out.push("<ol>"+items.join("")+"</ol>"); continue; }
    if(/^>/.test(l)){ const q=[]; while(i<lines.length&&/^>/.test(lines[i])){ q.push(lines[i].replace(/^>\\s?/,"")); i++; } out.push("<blockquote>"+q.map(inline).join("<br>")+"</blockquote>"); continue; }
    if(/^\\s*---\\s*$/.test(l)){ out.push("<hr>"); i++; continue; }
    if(!l.trim()){ i++; continue; }
    const para=[l]; i++;
    while(i<lines.length&&lines[i].trim()&&!/^(#{1,6}\\s|\`\`\`|>|\\s*[-*]\\s+|\\s*\\d+\\.\\s+|---)/.test(lines[i])){ para.push(lines[i]); i++; }
    out.push("<p>"+para.map(inline).join("<br>")+"</p>");
  }
  if(inCode) out.push('<pre class="md-code"><code>'+esc(code.join("\\n"))+"</code></pre>");
  return '<div class="md-body">'+out.join("")+"</div>";
}
$("docview").innerHTML=mdRender($("readmetext").textContent);
$("docCopy").onclick=async()=>{
  const t=$("readmetext").textContent;
  try{ await navigator.clipboard.writeText(t); $("docMsg").textContent="已复制，贴给 WorkBuddy 吧"; }
  catch(e){ const r=document.createRange(); r.selectNodeContents($("readmetext")); const sl=getSelection(); sl.removeAllRanges(); sl.addRange(r); $("docMsg").textContent="已选中，按 Ctrl+C"; }
  setTimeout(()=>{$("docMsg").textContent="";},2500);
};
async function wbJobs(){
  const box=$("wbjobs");if(!box)return;
  try{
    const r=await fetch("/plugins/agents/workbuddy/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    const list=j.in_flight||[];
    if(!list.length){box.textContent="没有在跑的、也没有待验收的。";return;}
    box.innerHTML=list.map(function(x){
      const tag=x.state==="running"?(x.stale?"在跑（超时没回来，去 runs 里核对）":"在跑"):"待验收";
      return '<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+esc(tag)+' · '+x.seconds+' 秒'
        +(x.ok===true?" · 成功":x.ok===false?" · 失败":"")+(x.reconciled?" · 补记":"")
        +(x.error?'<div style="color:#c00">'+esc(String(x.error).slice(0,200))+'</div>':"")
        +'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,100))+'</div>'
        +(x.state==="finished"?' <button type="button" class="wback" data-id="'+esc(x.id)+'">标已验收</button>':"")
        +'</div>';
    }).join("");
    box.querySelectorAll(".wback").forEach(function(b){
      b.onclick=async function(){
        b.disabled=true;
        try{ await fetch("/plugins/agents/workbuddy/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:b.dataset.id})}); }catch(e){}
        wbJobs();
      };
    });
  }catch(e){box.textContent="读不到："+e;}
}
if($("wbackall"))$("wbackall").onclick=async()=>{
  try{ await fetch("/plugins/agents/workbuddy/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); msg("已标"); }catch(e){}
  wbJobs();
};
wbload();
wbRuns();
wbJobs();
</script></body></html>`);
    },
    { title: "无头 WorkBuddy", settings: true },
  );
}
