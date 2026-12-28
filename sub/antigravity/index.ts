/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityAsk, antigravityStatus, normalizeAntigravity as normalize } from "./antigravity.ts";
import { makeJobs } from "../../shared/jobs.ts";
import { recordAntigravityQuota } from "./quota.ts";
import type { AntigravityConfig as Config } from "./antigravity.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");
/** 同步等结果的派活（marvis / antigravity）的临时登记：起手写一条，结束删掉。
 *  thinking-space 的「事件组」读这个目录，才知道它们正在处理。 */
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
    timedOut: r?.timedOut === true ? true : undefined,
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

  async function ask(prompt: string, args: any) {
    const use: Config = { ...cfg };
    if (typeof args?.model === "string" && args.model.trim()) use.model = args.model.trim();
    const t = Number(args?.timeout_seconds);
    if (t > 0) use.timeout_seconds = Math.min(1800, Math.floor(t));
    const sessionId = typeof args?.session_id === "string" ? args.session_id.trim() : "";
    const t0 = Date.now();
    const jobId = runId(t0);
    // 派出即记账：中途 reload、掉通知都不丢，醒来一看就知道这条还没收尾。
    await ledger.begin(jobId, prompt, { timeout_seconds: use.timeout_seconds, session_id: sessionId || undefined });
    const live = await liveBegin("antigravity", prompt);
    try {
      const r = await antigravityAsk(use, prompt, sessionId ? { sessionId } : undefined);
      await recordRun(prompt, r, t0, jobId);
      await ledger.finish(jobId, r, { conversation_id: r?.conversation_id, session_id: r?.conversation_id });
      if (r.ok && r.version && r.version !== cfg.version_seen) {
        cfg = { ...cfg, version_seen: r.version };
        try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响这次回答 */ }
      }
      void recordAntigravityQuota(DATA);
      return { ...r, job_id: jobId };
    } catch (error: any) {
      await ledger.finish(jobId, { ok: false, error: error?.message ?? String(error) });
      throw error;
    } finally { await liveEnd(live); }
  }

  ctx.tools.register({
    name: "antigravity_status",
    description:
      "看 Antigravity（Google 那个 IDE）的后端在不在：daemon 端口、版本、会话数。不派活，只查看。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: async () => {
      await reload();
      void recordAntigravityQuota(DATA);
      return JSON.stringify({ ...(await antigravityStatus(cfg)), in_flight: await ledger.inFlight() });
    },
  });

  ctx.tools.register({
    name: "antigravity_run",
    description:
      "让 Antigravity 里的 Gemini 干一件活，同步等它说完。它在那个 IDE 的上下文里跑，擅长读代码、出方案、做审美判断。跟 codex_run 不同：这个是等结果回来。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        model: { type: "string", description: "flash_lite / flash / pro / 具体模型 id，省略按配置" },
        timeout_seconds: { type: "integer", description: "最多等几秒，默认按配置的 240" },
        session_id: {
          type: "string",
          description: "已有会话 id（上次返回的 conversation_id）；给了就在那个会话里续聊（send-message --as-user），不给就新开",
        },
      },
      required: ["prompt"],
    },
    danger: "ask",
    run: async (args: any) => {
      await reload();
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) return JSON.stringify({ ok: false, error: "prompt 不能为空" });
      return JSON.stringify(await ask(prompt, args));
    },
  });

  ctx.tools.register({
    name: "antigravity_ack",
    description:
      "把 Antigravity 派活台账里已经验收的活标掉：给 id 标那一条，不给就把所有跑完待验收的都标掉。标完 antigravity_status 的 in_flight 里就不再出现它们。",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "要标的 job_id（antigravity_run 返回的那个），省略则把所有 finished 的都标掉" },
      },
    },
    danger: "safe",
    run: async (args: any) => {
      const id = typeof args?.id === "string" && args.id.trim() ? args.id.trim() : "";
      const done = await ledger.ack(id || undefined);
      return JSON.stringify({ ok: true, acked: done, count: done.length });
    },
  });

  ctx.web.api("/plugins/agents/antigravity/jobs", async (_req: any, res: any) => {
    const now = Date.now();
    const jobs = await ledger.list();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, in_flight: await ledger.inFlight(now), items: jobs.slice(0, 12).map((j) => ledger.view(j, now)) }));
  });

  ctx.web.api("/plugins/agents/antigravity/jobs/ack", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/antigravity/save", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/antigravity/run", async (req: any, res: any) => {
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
      return reply(200, await ask(prompt, body));
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/antigravity/status", async (_req: any, res: any) => {
    await reload();
    void recordAntigravityQuota(DATA);
    let body: any;
    try {
      body = await antigravityStatus(cfg);
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/antigravity/runs", async (_req: any, res: any) => {
    const items = await listRuns(12);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, items }));
  });

  ctx.web.page(
    "/plugins/agents/antigravity/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      let readme = "";
      try {
        readme = await readFile(join(HERE, "README.md"), "utf8");
      } catch {
        readme = "（sub/antigravity/README.md 缺失）";
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 Antigravity</title><link rel="stylesheet" href="/ui/styles.css">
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
  <fieldset><legend>Antigravity 后端</legend>
    <p class="hint" id="aginfo">读取中…</p>
    <button id="agcheck" type="button">查一次</button>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="agprompt" type="text" placeholder="写下要交给 Antigravity 的任务">
    <input id="agsession" type="text" placeholder="续聊：填已有会话 id（留空新开）">
    <button id="agrun" type="button">发</button>
    <div id="agout" class="hint" style="white-space:pre-wrap"></div>
  </fieldset>
  <fieldset><legend>在跑 / 未验收</legend>
    <p class="hint">派出去还没等到它收尾的活都在这里：<b>在跑</b>是派出去了还没回来，<b>待验收</b>是跑完了等我验（验完点「标已验收」）。超过派它时给的时限还没结束的会标「可能挂了」——那是通知丢了或者进程没了，要去运行记录里核对。</p>
    <div id="jobs" class="hint">读取中…</div>
    <button id="agackall" type="button">全部标已验收</button>
  </fieldset>
  <fieldset><legend>最近几次</legend>
    <div id="runs" class="hint">读取中…</div>
  </fieldset>
</section>
<section class="pg" id="pg-setup" hidden>
  <fieldset><legend>设置</legend>
    <label for="install_dir">安装目录</label>
    <input id="install_dir" type="text" value="${esc(cfg.install_dir)}" placeholder="留空自动查找（Windows: resources\\bin\\language_server.exe；Linux/macOS: resources/bin/language_server）">
    <label for="address">服务地址</label>
    <input id="address" type="text" value="${esc(cfg.address)}">
    <label for="csrf_token">CSRF 令牌</label>
    <input id="csrf_token" type="password" value="${esc(cfg.csrf_token)}">
    <label for="timeout_seconds">最多等（秒）</label>
    <input id="timeout_seconds" type="number" min="1" max="1800" value="${cfg.timeout_seconds}">
    <label for="model">模型</label>
    <input id="model" type="text" value="${esc(cfg.model)}" placeholder="flash_lite / flash / pro 或模型 ID">
    <label for="title_prefix">对话标题前缀</label>
    <input id="title_prefix" type="text" value="${esc(cfg.title_prefix)}">
    <p class="hint">上次连通的版本为 ${esc(cfg.version_seen || "（还没连过）")}</p>
  </fieldset>
  <button id="save">保存</button>
</section>
<section class="pg" id="pg-doc" hidden>
  <fieldset><legend>接入说明（喂给 Antigravity 用）</legend>
    <p class="hint">这一段是给 Antigravity 自己看的对齐说明：这边怎么调它、实测到哪些行为、想请它确认什么。复制下面整段，贴到 Antigravity 的对话框里。</p>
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
  const body={
    install_dir:$("install_dir").value,address:$("address").value,csrf_token:$("csrf_token").value,
    timeout_seconds:Number($("timeout_seconds").value),model:$("model").value,title_prefix:$("title_prefix").value
  };
  $("save").disabled=true;
  try{
    const r=await fetch("/plugins/agents/antigravity/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    j.ok?msg("已保存"):msg("保存失败："+(j.error||"未知"),"#c00");
  }catch(e){msg("保存失败："+e,"#c00");}
  finally{$("save").disabled=false;}
};
function agshow(t){const el=$("agout");if(el)el.textContent=t;}
async function agrun(){
  const p=$("agprompt").value.trim();
  if(!p){agshow("先写一句");return;}
  const b=$("agrun");b.disabled=true;agshow("等它说…");
  try{
    const body={prompt:p};
    const sid=$("agsession").value.trim();
    if(sid) body.session_id=sid;
    const r=await fetch("/plugins/agents/antigravity/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    if(j.conversation_id){const sEl=$("agsession");if(sEl&&!sEl.value.trim())sEl.value=j.conversation_id;}
    agshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+j.answer):("失败："+(j.error||"未知")));
  }catch(e){agshow("失败："+e);}
  finally{b.disabled=false;}
  agload(); agRuns(); agJobs();
}
async function agJobs(){
  const box=$("jobs");
  try{
    const r=await fetch("/plugins/agents/antigravity/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    const list=j.in_flight||[];
    if(!list.length){box.textContent="没有在跑的，也没有待验收的。";return;}
    box.innerHTML=list.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+({running:"在跑",finished:"待验收"}[x.state]||x.state)
      +(x.stale?' · <span style="color:#c00">可能挂了</span>':"")+(x.state==="finished"&&x.ok===false?' · <span style="color:#c00">失败</span>':"")
      +(x.seconds!=null?' · '+x.seconds+' 秒':"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'
      +(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,200))+'</div>':"")
      +(x.state==="finished"?' <button type="button" class="agack" data-id="'+esc(x.id)+'">标已验收</button>':"")+'</div>').join("");
    box.querySelectorAll(".agack").forEach(b=>b.onclick=async()=>{
      b.disabled=true;
      try{ await fetch("/plugins/agents/antigravity/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:b.dataset.id})}); }
      catch(e){ msg("标失败："+e,"#c00"); }
      agJobs();
    });
  }catch(e){box.textContent="读取失败："+e;}
}
if($("agackall"))$("agackall").onclick=async()=>{
  try{ await fetch("/plugins/agents/antigravity/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); msg("已标"); }
  catch(e){ msg("标失败："+e,"#c00"); }
  agJobs();
};
async function agload(){
  const el=$("aginfo");
  el.textContent="读取中…";
  try{
    const r=await fetch("/plugins/agents/antigravity/status",{method:"POST"});
    const j=await r.json();
    el.textContent=(j.ok?"已连接":j.reason||j.error||"未连接")
      +(j.daemon?" · 端口 "+j.daemon.port+" · 版本 "+(j.daemon.version||"未知"):"")
      +(j.version_changed?"（上次为 "+j.version_seen+"）":"")
      +" · 会话数 "+(j.conversations??"未知");
  }catch(e){el.textContent="读不到："+e;}
}
async function agRuns(){
  const box=$("runs");
  try{
    const r=await fetch("/plugins/agents/antigravity/runs",{method:"POST"});
    const j=await r.json();
    if(!j.ok){box.textContent="读取失败";return;}
    if(!j.items.length){box.textContent="还没有跑过。";return;}
    box.innerHTML=j.items.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+(x.ok?"完成":"失败")+' · '+x.seconds+' 秒'+(x.conversation_id?' · 对话 '+esc(String(x.conversation_id).slice(0,8)):"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'+(x.text?'<div style="margin-top:4px">'+esc(String(x.text).slice(0,300))+'</div>':"")+(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,300))+'</div>':"")+'</div>').join("");
  }catch(e){box.textContent="读取失败："+e;}
}
$("agcheck").onclick=agload;
$("agrun").onclick=agrun;
agload();
agRuns();
agJobs();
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
  try{ await navigator.clipboard.writeText(t); $("docMsg").textContent="已复制，贴给 Antigravity 吧"; }
  catch(e){ const r=document.createRange(); r.selectNodeContents($("readmetext")); const sl=getSelection(); sl.removeAllRanges(); sl.addRange(r); $("docMsg").textContent="已选中，按 Ctrl+C"; }
  setTimeout(()=>{$("docMsg").textContent="";},2500);
};
</script></body></html>`);
    },
    { title: "无头 Antigravity", settings: true },
  );
}
