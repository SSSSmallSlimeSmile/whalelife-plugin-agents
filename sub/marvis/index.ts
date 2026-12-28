/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { marvisAsk, marvisStatus, listConversations, normalizeMarvis as normalize } from "./marvis.ts";
import type { MarvisConfig as Config } from "./marvis.ts";
import { writeQuota } from "../../shared/quota.ts";
import { makeJobs } from "../../shared/jobs.ts";
import { notifyJob, settle } from "../../shared/finish.ts";
import { reconcileJobs } from "../../shared/reconcile.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");
/** 同步等结果的派活（marvis / antigravity）的临时登记：起手写一条，结束删掉。
 *  thinking-space 的「事件组」读这个目录，才知道它们正在处理。 */
const LIVE = join(DATA, "live");
/** marvisStatus 带回 wallet 时记一条额度快照，给总览页显示；没有就什么都不写。 */
function numOrNull(v: any): number | null {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n) ? null : n;
}
async function noteWallet(r: any) {
  const w = r?.wallet;
  if (!w || typeof w !== "object") return;
  // Marvis 的 token.wallet 回的是 avail_tokens / total_tokens / used_tokens（单位 tokens）；
  // 别的形状照 available / total / used 读。字段读不到就不写，免得总览页显示一个假 0。
  const available = numOrNull(w.available) ?? numOrNull(w.avail_tokens);
  const total = numOrNull(w.total) ?? numOrNull(w.total_tokens);
  const used = numOrNull(w.used) ?? numOrNull(w.used_tokens);
  if (available === null && total === null && used === null) return;
  await writeQuota(DATA, { at: Date.now(), kind: "wallet", unit: "tokens", available, total, used });
}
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
async function recordRun(prompt: string, r: any, started: number, id?: string) {
  const ended = Date.now();
  const rec: any = {
    id: id || runId(started),
    started,
    ended,
    seconds: Number(((ended - started) / 1000).toFixed(1)),
    ok: !!r?.ok,
    prompt: String(prompt ?? "").slice(0, 500),
    text: String(r?.text ?? r?.answer ?? "").slice(0, 2000),
    error: r?.ok ? undefined : String(r?.error ?? "").slice(0, 500),
    conversation_id: r?.conversation_id ?? undefined,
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
  reconcileJobs({ ledger, label: "无头 Marvis", logger: ctx.logger, defaultTimeout: cfg.timeout_seconds, onSettled: (id) => notifyJob(ledger, id, { agent: "marvis-stale", cfg, logger: ctx.logger, label: "无头 Marvis 补记" }) });

  ctx.tools.register({
    name: "marvis_run",
    description:
      "让 Marvis 干一件轻活（翻译、总结、改写这类），同步等结果。跑在本机桌面 agent 里，用它的额度。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        conversation_id: { type: "string", description: "接某个已有对话，省略用最近一条" },
        timeout_seconds: { type: "integer", description: "任务时间上限（秒），默认 90，最长 540（宿主插件调用默认 600 秒就切，留了余量）" },
      },
      required: ["prompt"],
    },
    danger: "ask",
    run: async (args: any) => {
      await reload();
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) return JSON.stringify({ ok: false, error: "prompt 不能为空" });
      const use: Config = {
        ...cfg,
        conversation_id:
          typeof args?.conversation_id === "string" && args.conversation_id.trim()
            ? args.conversation_id.trim()
            : cfg.conversation_id,
      };
      const t = Number(args?.timeout_seconds);
      if (t > 0) use.timeout_seconds = Math.min(540, Math.floor(t));
      const t0 = Date.now();
      const jobId = runId(t0);
      // 派出即记账：中途 reload、掉通知都不丢，醒来一看就知道这条还没收尾。
      await ledger.begin(jobId, prompt, { timeout_seconds: use.timeout_seconds, conversation_id: use.conversation_id || undefined });
      const live = await liveBegin("marvis", prompt);
      try {
        const r = await marvisAsk(use, prompt);
        await recordRun(prompt, r, t0, jobId);
        await settle(ledger, jobId, r, { conversation_id: r?.conversation_id }, { agent: "marvis", cfg, logger: ctx.logger, label: "无头 Marvis" });
        if (r.ok && r.version && r.version !== cfg.version_seen) {
          cfg = { ...cfg, version_seen: r.version };
          try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响这次回答 */ }
        }
        return JSON.stringify({ ...r, job_id: jobId });
      } catch (error: any) {
        await settle(ledger, jobId, { ok: false, error: error?.message ?? String(error) }, {}, { agent: "marvis", cfg, logger: ctx.logger, label: "无头 Marvis" });
        throw error;
      } finally { await liveEnd(live); }
    },
  });

  ctx.web.api("/plugins/agents/marvis/status", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      const r = await marvisStatus(cfg);
      await noteWallet(r);
      body = { ...r, in_flight: await ledger.inFlight() };
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/marvis/jobs", async (_req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/marvis/jobs/ack", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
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
      return reply(200, { ok: true, acked: done, count: done.length });
    } catch (error: any) {
      return reply(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/marvis/save", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/marvis/run", async (req: any, res: any) => {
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
      const prompt = String(body?.prompt ?? "").trim();
      if (!prompt) return reply(400, { ok: false, error: "prompt 不能为空" });
      const t = Number(body?.timeout_seconds);
      const use: Config = t > 0 ? { ...cfg, timeout_seconds: Math.min(540, Math.floor(t)) } : cfg;
      const t0 = Date.now();
      const jobId = runId(t0);
      await ledger.begin(jobId, prompt, { timeout_seconds: use.timeout_seconds, conversation_id: use.conversation_id || undefined });
      let r: any;
      try {
        r = await marvisAsk(use, prompt);
        await recordRun(prompt, r, t0, jobId);
        await settle(ledger, jobId, r, { conversation_id: r?.conversation_id }, { agent: "marvis", cfg, logger: ctx.logger, label: "无头 Marvis" });
      } catch (error: any) {
        await settle(ledger, jobId, { ok: false, error: error?.message ?? String(error) }, {}, { agent: "marvis", cfg, logger: ctx.logger, label: "无头 Marvis" });
        throw error;
      }
      if (r.ok && r.version && r.version !== cfg.version_seen) {
        cfg = { ...cfg, version_seen: r.version };
        try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响 */ }
      }
      return reply(200, { ...r, job_id: jobId });
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/marvis/", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      body = await marvisStatus(cfg);
      await noteWallet(body);
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/marvis/runs", async (_req: any, res: any) => {
    const items = await listRuns(12);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, items }));
  });

  ctx.web.api("/plugins/agents/marvis/conversations", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      body = await listConversations(cfg, 30);
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.page(
    "/plugins/agents/marvis/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      let readme = "";
      try {
        readme = await readFile(join(HERE, "README.md"), "utf8");
      } catch {
        readme = "（sub/marvis/README.md 缺失）";
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 Marvis</title><link rel="stylesheet" href="/ui/styles.css">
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
  <fieldset><legend>Marvis 后端</legend>
    <p class="hint">腾讯那个桌面 agent。它启动时把网关 token 写进日志，这边读出来连它的 WebSocket，发一句话、收回答。轻活（翻译、总结、改写）丢给它，用它的额度，不占这边的上下文。</p>
    <p class="hint" id="mvinfo">读取中…</p>
    <button id="mvcheck" type="button">查一次</button>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="mvprompt" type="text" placeholder="比如：把「今天天气不错」翻成英文">
    <button id="mvrun" type="button">发</button>
    <div id="mvout" class="hint"></div>
  </fieldset>
  <fieldset><legend>在跑 / 未验收</legend>
    <p class="hint">派出去还没等到它收尾的活都在这里：<b>在跑</b>是派出去了还没回来，<b>待验收</b>是跑完了等我验（验完点「标已验收」）。超过派它时给的时限还没结束的会标「可能挂了」——那是通知丢了或者进程没了，要去 runs 里核对。</p>
    <div id="jobs" class="hint">读取中…</div>
    <button id="mvackall" type="button">全部标已验收</button>
  </fieldset>
  <fieldset><legend>最近几次</legend>
    <div id="runs" class="hint">读取中…</div>
  </fieldset>
</section>
<section class="pg" id="pg-setup" hidden>
  <fieldset><legend>Marvis</legend>
    <label for="mvinstdir">安装目录</label>
    <input id="mvinstdir" type="text" value="${esc(cfg.install_dir)}" placeholder="留空自动查找（Windows 如 D:\\Marvis\\Application；Linux/macOS 查常见目录）">
    <p class="hint">下面按版本号分子目录，自动取最新那个；它升级换了版本号也能跟上。留空会按当前平台（Windows / Linux / macOS）的常见目录探测。</p>
    <div class="row">
      <div><label for="mvhost">网关主机（默认 127.0.0.1）</label><input id="mvhost" type="text" value="${esc(cfg.host)}" placeholder="127.0.0.1；局域网/端口转发填网关所在 IP"></div>
      <div><label for="mvport">网关端口</label><input id="mvport" type="number" min="0" max="65535" value="${cfg.port}"></div>
      <div><label for="mvtimeout">任务时间上限（秒）</label><input id="mvtimeout" type="number" min="5" max="540" value="${cfg.timeout_seconds}"></div>
    </div>
    <p class="hint">「任务时间上限」= 这边最多等它多久：默认 90 秒，最长 540 秒——宿主一次插件调用默认 600 秒就会把插件切成故障，所以封顶留了 60 秒余量；超时会断开、报「等了 N 秒还没说完」，Marvis 那边还在跑。端口填 0 就按日志里报的来。局域网远程使用时手填 token、网关主机和端口即可，不要求本机有 Marvis 安装目录/日志；需要把 Marvis 本地网关端口暴露到局域网（或做端口转发）。</p>
    <label for="mvtoken">token（一般不用填）</label>
    <input id="mvtoken" type="text" value="${esc(cfg.token)}" placeholder="留空自动从日志里捞，它每次启动都会换">
    <label for="mvconv">固定对话 id</label>
    <input id="mvconv" type="text" value="${esc(cfg.conversation_id)}" placeholder="留空用最近一条">
    <div class="row">
      <div><button id="mvconvload" type="button">列出会话</button></div>
      <div><select id="mvconvlist"><option value="">（点左边「列出会话」加载）</option></select></div>
    </div>
    <p class="hint" id="mvconvinfo">选一条就把它填进上面的 id，点保存才生效；留空则每次用最近一条。</p>
    <p class="hint">上次连通的版本：${esc(cfg.version_seen || "（还没连过）")}。对不上就说明 Marvis 升级过，协议可能要重摸。</p>
  </fieldset>
  <button id="save">保存</button>
</section>
<section class="pg" id="pg-doc" hidden>
  <fieldset><legend>接入说明（喂给 Marvis 用）</legend>
    <p class="hint">这一段是给 Marvis 自己看的对齐说明：这边怎么调它、实测到哪些行为、想请它确认什么。复制下面整段，贴到 Marvis 的对话框里。</p>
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
  const body={install_dir:$("mvinstdir").value,host:$("mvhost").value,port:Number($("mvport").value),timeout_seconds:Number($("mvtimeout").value),token:$("mvtoken").value,conversation_id:$("mvconv").value};
  $("save").disabled=true;
  try{
    const r=await fetch("/plugins/agents/marvis/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    j.ok?msg("已保存"):msg("保存失败："+(j.error||"未知"),"#c00");
  }catch(e){msg("保存失败："+e,"#c00");}
  finally{$("save").disabled=false;}
};
async function mvload(){
  const el=$("mvinfo");
  if(!el) return;
  el.textContent="读取中…";
  try{
    const r=await fetch("/plugins/agents/marvis/",{method:"POST"});
    const j=await r.json();
    if(!j.ok){el.textContent="读不到："+(j.error||"未知");return;}
    const t=j.token&&j.token.found?("token 在 "+(j.token.from||"").split("\\\\").pop()+" · 端口 "+j.token.port):"token 没找到（Marvis 开着吗）";
    const w=j.wallet&&(j.wallet.available!==undefined||j.wallet.used!==undefined)?(" · 额度 剩 "+(j.wallet.available??"?")+" / 共 "+(j.wallet.total??"?")):"";
    el.textContent="版本 "+j.version+" · "+t+" · "+(j.connected?"连得上":"连不上"+(j.connect_error?"（"+j.connect_error+"）":""))+w
      +(j.version_changed?" · 它从 "+j.version_changed.from+" 升到了 "+j.version_changed.to+"，协议可能要重摸":"");
  }catch(e){el.textContent="读不到："+e;}
}
function mvshow(t){const el=$("mvout");if(el)el.textContent=t;}
async function mvrun(){
  const p=$("mvprompt").value.trim();
  if(!p){mvshow("先写一句");return;}
  const b=$("mvrun");b.disabled=true;mvshow("等它说…（最多 90 秒）");
  try{
    const r=await fetch("/plugins/agents/marvis/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt:p})});
    const j=await r.json();
    mvshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+j.text):("失败："+(j.error||"未知")));
  }catch(e){mvshow("失败："+e);}
  finally{b.disabled=false;}
  mvload(); mvRuns(); mvJobs();
}
async function mvRuns(){
  const box=$("runs");
  try{
    const r=await fetch("/plugins/agents/marvis/runs",{method:"POST"});
    const j=await r.json();
    if(!j.ok){box.textContent="读取失败";return;}
    if(!j.items.length){box.textContent="还没有跑过。";return;}
    box.innerHTML=j.items.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+(x.ok?"完成":"失败")+' · '+x.seconds+' 秒'+(x.conversation_id?' · 对话 '+esc(String(x.conversation_id).slice(0,8)):"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'+(x.text?'<div style="margin-top:4px">'+esc(String(x.text).slice(0,300))+'</div>':"")+(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,300))+'</div>':"")+'</div>').join("");
  }catch(e){box.textContent="读取失败："+e;}
}
async function mvJobs(){
  const box=$("jobs");
  try{
    const r=await fetch("/plugins/agents/marvis/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    const list=j.in_flight||[];
    if(!list.length){box.textContent="没有在跑的，也没有待验收的。";return;}
    box.innerHTML=list.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+({running:"在跑",finished:"待验收"}[x.state]||x.state)
      +(x.stale?' · <span style="color:#c00">可能挂了</span>':"")+(x.state==="finished"&&x.ok===false?' · <span style="color:#c00">失败</span>':"")+(x.reconciled?' · <span style="color:#a60">补记</span>':"")
      +(x.seconds!=null?' · '+x.seconds+' 秒':"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'
      +(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,200))+'</div>':"")
      +(x.state==="finished"?' <button type="button" class="mvack" data-id="'+esc(x.id)+'">标已验收</button>':"")+'</div>').join("");
    box.querySelectorAll(".mvack").forEach(b=>b.onclick=async()=>{
      b.disabled=true;
      try{ await fetch("/plugins/agents/marvis/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:b.dataset.id})}); }
      catch(e){ msg("标失败："+e,"#c00"); }
      mvJobs();
    });
  }catch(e){box.textContent="读取失败："+e;}
}
if($("mvackall"))$("mvackall").onclick=async()=>{
  try{ await fetch("/plugins/agents/marvis/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); msg("已标"); }
  catch(e){ msg("标失败："+e,"#c00"); }
  mvJobs();
};
const convSel=$("mvconvlist");
async function mvConvs(){
  const info=$("mvconvinfo");
  if(!convSel) return;
  convSel.innerHTML='<option value="">读取中…</option>';
  try{
    const r=await fetch("/plugins/agents/marvis/conversations",{method:"POST"});
    const j=await r.json();
    if(!j.ok){convSel.innerHTML='<option value="">读取失败</option>';if(info)info.textContent="读不到会话列表："+(j.error||"未知");return;}
    if(!j.items||!j.items.length){convSel.innerHTML='<option value="">（没有会话）</option>';if(info)info.textContent="Marvis 里还没有对话。";return;}
    convSel.innerHTML='<option value="">— 选一条填进上面的 id —</option>'+j.items.map(c=>'<option value="'+esc(c.conversation_id)+'">'+esc(String(c.title||"(无标题)").slice(0,40))+' · '+esc(String(c.updated_at||"").slice(0,16).replace("T"," "))+'</option>').join("");
    if(info)info.textContent="共 "+j.total+" 条"+(j.has_more?"（只列了前 "+j.items.length+" 条）":"")+"，选一条会填进上面的 id。";
  }catch(e){convSel.innerHTML='<option value="">读取失败</option>';if(info)info.textContent="读不到会话列表："+e;}
}
if(convSel)convSel.onchange=()=>{ if(convSel.value){ $("mvconv").value=convSel.value; msg("已填进固定对话 id，记得点保存"); } };
if($("mvconvload"))$("mvconvload").onclick=mvConvs;
if($("mvcheck"))$("mvcheck").onclick=mvload;
if($("mvrun"))$("mvrun").onclick=mvrun;
mvload();
mvRuns();
mvJobs();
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
  try{ await navigator.clipboard.writeText(t); $("docMsg").textContent="已复制，贴给 Marvis 吧"; }
  catch(e){ const r=document.createRange(); r.selectNodeContents($("readmetext")); const sl=getSelection(); sl.removeAllRanges(); sl.addRange(r); $("docMsg").textContent="已选中，按 Ctrl+C"; }
  setTimeout(()=>{$("docMsg").textContent="";},2500);
};
</script></body></html>`);
    },
    { title: "无头 Marvis", settings: true },
  );
}
