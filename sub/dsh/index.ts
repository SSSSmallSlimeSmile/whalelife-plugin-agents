/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dshRun, dshStatus, normalizeDsh, writeDshPatch } from "./dsh.ts";
import { makeJobs } from "../../shared/jobs.ts";
import { refreshDshQuota } from "./quota.ts";
import type { DshConfig as Config, DshPermission } from "./dsh.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");
const WORK = join(DATA, "work");
/** 同步等结果的派活（和 marvis / antigravity 一样）的临时登记：起手写一条，结束删掉。
 *  thinking-space 的「状态记录」读这个目录，才知道 DSH 正在处理。 */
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
    text: String(r?.text ?? "").slice(0, 2000),
    error: r?.ok ? undefined : String(r?.error ?? "").slice(0, 500),
    session_id: r?.sessionId ?? undefined,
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

const PERMS: DshPermission[] = ["read-only", "workspace-write", "danger-full-access"];

export async function apply(ctx: Context) {
  let cfg: Config = normalizeDsh(null);
  const reload = async () => {
    try {
      cfg = normalizeDsh(await ctx.config.read<Partial<Config>>("config.json"));
    } catch {
      cfg = normalizeDsh(null);
    }
  };
  await reload();
  await mkdir(WORK, { recursive: true });

  const doRun = async (prompt: string, opts: any) => {
    const live = await liveBegin("dsh", prompt);
    const t0 = Date.now();
    const jobId = runId(t0);
    try {
      const cwd = typeof opts?.cwd === "string" && opts.cwd.trim() ? opts.cwd.trim() : (cfg.default_cwd || WORK);
      try { await mkdir(cwd, { recursive: true }); } catch { /* 目录建不了就交给 spawn 报错 */ }
      const patchFile = await writeDshPatch(cfg, DATA).catch(() => "");
      const t = Number(opts?.timeout_seconds);
      const timeoutSeconds = t > 0 ? Math.min(3600, Math.floor(t)) : cfg.timeout_seconds;
      // 派出即记账：这一条一直挂到验收为止，中途 reload / 掉通知都不丢。
      await ledger.begin(jobId, prompt, cwd, timeoutSeconds);
      const r = await dshRun(cfg, {
        task: prompt,
        cwd,
        sessionId: typeof opts?.session_id === "string" && opts.session_id.trim() ? opts.session_id.trim() : undefined,
        permissionMode: PERMS.includes(opts?.permission_mode) ? opts.permission_mode : cfg.permission_mode,
        timeoutSeconds,
        patchFile: patchFile || undefined,
      });
      await recordRun(prompt, r, t0, jobId);
      await ledger.finish(jobId, r);
      return { ...r, job_id: jobId };
    } catch (error: any) {
      await ledger.finish(jobId, { ok: false, seconds: Math.round((Date.now() - t0) / 100) / 10, error: error?.message ?? String(error) });
      throw error;
    } finally {
      await liveEnd(live);
    }
  };

  ctx.tools.register({
    name: "dsh_status",
    description:
      "看无头 DSH 的状态：DeepSeek Harness 的 exe 和 headless CLI 找没找到、版本、当前默认权限档/模型/思考程度，以及最近几次运行记录。不派活，只查看。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: async () => {
      await reload();
      await refreshDshQuota(DATA).catch(() => {}); // 额度只是展示件，失败不吵
      const st = dshStatus(cfg);
      const runs = await listRuns(5);
      const now = Date.now();
      const jobs = await ledger.list();
      const inFlight = jobs.filter((j) => j.state !== "acked").map((j) => ledger.view(j, now));
      return JSON.stringify({
        ok: st.ok,
        ...st,
        in_flight: inFlight,
        recent: runs.map((r) => ({ id: r.id, ok: r.ok, seconds: r.seconds, prompt: r.prompt })),
      });
    },
  });

  ctx.tools.register({
    name: "dsh_run",
    description:
      "把一件任务交给 DSH（DeepSeek Harness）的 headless CLI 跑，同步等结果回来。用桌面版保存的 DeepSeek 账号额度，不占这边上下文。传 session_id 可以接着上一次会话继续。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        session_id: { type: "string", description: "接一条已有会话（上次回执里的 session_id），省略则新开" },
        cwd: { type: "string", description: "工作目录，省略用设置的默认目录" },
        permission_mode: { type: "string", description: "read-only / workspace-write / danger-full-access，省略用设置里的" },
        timeout_seconds: { type: "integer", description: "最多等几秒，省略按设置的" },
      },
      required: ["prompt"],
    },
    danger: "ask",
    run: async (args: any) => {
      await reload();
      const prompt = String(args?.prompt ?? args?.task ?? "").trim();
      if (!prompt) return JSON.stringify({ ok: false, error: "prompt 不能为空" });
      return JSON.stringify(await doRun(prompt, args));
    },
  });

  ctx.tools.register({
    name: "dsh_ack",
    description:
      "把 DSH 派活台账里已经验收的活标掉：给 id 标那一条，不给就把所有跑完待验收的都标掉。标完 dsh_status 的 in_flight 里就不再出现它们。",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "要标的 job_id（dsh_run 返回的那个），省略则把所有 finished 的都标掉" },
      },
    },
    danger: "safe",
    run: async (args: any) => {
      const id = typeof args?.id === "string" && args.id.trim() ? args.id.trim() : "";
      const done = await ledger.ack(id || undefined);
      return JSON.stringify({ ok: true, acked: done, count: done.length });
    },
  });

  ctx.web.api("/plugins/agents/dsh/jobs", async (_req: any, res: any) => {
    const now = Date.now();
    const jobs = await ledger.list();
    const body = {
      ok: true,
      in_flight: jobs.filter((j) => j.state !== "acked").map((j) => ledger.view(j, now)),
      items: jobs.slice(0, 12).map((j) => ledger.view(j, now)),
    };
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/dsh/jobs/ack", async (req: any, res: any) => {
    let id = "";
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.trim() ? JSON.parse(raw) : {};
      id = typeof body?.id === "string" ? body.id.trim() : "";
    } catch { /* 空 body 就是全标 */ }
    const done = await ledger.ack(id || undefined);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, acked: done, count: done.length }));
  });

  ctx.web.api("/plugins/agents/dsh/save", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const patch = raw.trim() ? JSON.parse(raw) : {};
      const merged = normalizeDsh({ ...cfg, ...patch });
      await ctx.config.save("config.json", merged);
      cfg = merged;
      return reply(200, { ok: true, ...merged });
    } catch (error: any) {
      return reply(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/dsh/status", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      const now = Date.now();
      await refreshDshQuota(DATA).catch(() => {});
      const jobs = await ledger.list();
      body = {
        ...dshStatus(cfg),
        in_flight: jobs.filter((j) => j.state !== "acked").map((j) => ledger.view(j, now)),
      };
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/dsh/run", async (req: any, res: any) => {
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
      const prompt = String(body?.prompt ?? body?.task ?? "").trim();
      if (!prompt) return reply(400, { ok: false, error: "prompt 不能为空" });
      return reply(200, await doRun(prompt, body));
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/dsh/runs", async (_req: any, res: any) => {
    const items = await listRuns(12);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, items }));
  });

  ctx.web.page(
    "/plugins/agents/dsh/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      let readme = "";
      try {
        readme = await readFile(join(HERE, "README.md"), "utf8");
      } catch {
        readme = "（sub/dsh/README.md 缺失）";
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 DSH</title><link rel="stylesheet" href="/ui/styles.css">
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
  <fieldset><legend>DSH 后端</legend>
    <p class="hint">DeepSeek Harness 自带的 headless CLI：一句任务进、最终回答出。用桌面版已登录的 DeepSeek 账号额度。它能续会话（session_id）。</p>
    <p class="hint" id="dsinfo">读取中…</p>
    <button id="dscheck" type="button">查一次</button>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="dsprompt" type="text" placeholder="比如：只回两个字：收到">
    <label for="dssess">续聊会话 id（留空新开）</label>
    <input id="dssess" type="text" placeholder="留空新开；填上次的会话 id 就接着聊">
    <button id="dsrun" type="button">发</button>
    <div id="dsout" class="hint" style="white-space:pre-wrap"></div>
  </fieldset>
  <fieldset><legend>在跑 / 未验收</legend>
    <p class="hint">派出即登记：在跑 → 待验收 → 标过才消失，跨 reload 也在。超过派它时给的时限还没结束的，标「可能挂了」。</p>
    <div id="jobs" class="hint">读取中…</div>
    <button id="dsackall" type="button">全部标已验收</button>
  </fieldset>
  <fieldset><legend>最近几次</legend>
    <div id="runs" class="hint">读取中…</div>
  </fieldset>
</section>
<section class="pg" id="pg-setup" hidden>
  <fieldset><legend>DSH</legend>
    <label for="dsexe">DeepSeek Harness 可执行文件路径</label>
    <input id="dsexe" type="text" value="${esc(cfg.dsh_exe)}" placeholder="留空自动查找（Windows 如 D:\\DSH\\DeepSeek Harness.exe；Linux/macOS 查 PATH 或常见目录）">
    <label for="dscli">cli.js 路径（留空自动推）</label>
    <input id="dscli" type="text" value="${esc(cfg.cli_js)}" placeholder="留空 = <exe 目录>\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js">
    <label for="dscwd">默认工作目录（留空用 data/work）</label>
    <input id="dscwd" type="text" value="${esc(cfg.default_cwd)}">
    <div class="row">
      <div><label for="dsperm">权限档（--permission-mode）</label>
        <select id="dsperm">
          <option value="read-only" ${cfg.permission_mode === "read-only" ? "selected" : ""}>read-only</option>
          <option value="workspace-write" ${cfg.permission_mode === "workspace-write" ? "selected" : ""}>workspace-write</option>
          <option value="danger-full-access" ${cfg.permission_mode === "danger-full-access" ? "selected" : ""}>danger-full-access</option>
        </select>
      </div>
      <div><label for="dstimeout">最多等（秒）</label><input id="dstimeout" type="number" min="5" max="3600" value="${cfg.timeout_seconds}"></div>
    </div>
    <p class="hint">权限档只对 workspace-write 有意义地放开文件写入；approval-policy 固定 never（headless 没人可批）。danger-full-access 会放开命令与文件系统限制。</p>
    <label for="dsmodel">模型（留空用 profile 里的）</label>
    <input id="dsmodel" type="text" value="${esc(cfg.model)}" placeholder="deepseek-flash">
    <label for="dsreason">思考程度（留空同上）</label>
    <select id="dsreason">
      <option value="" ${cfg.reasoning === "" ? "selected" : ""}>（不覆盖，用 profile 默认）</option>
      <option value="off" ${cfg.reasoning === "off" ? "selected" : ""}>off</option>
      <option value="low" ${cfg.reasoning === "low" ? "selected" : ""}>low</option>
      <option value="high" ${cfg.reasoning === "high" ? "selected" : ""}>high</option>
      <option value="max" ${cfg.reasoning === "max" ? "selected" : ""}>max</option>
    </select>
    <p class="hint">DeepSeek 两条路由只认 off / low / high / max；填 medium 会报 UNSUPPORTED_REASONING_EFFORT。自定义 provider 的档位以那边为准。</p>
    <label for="dsprovider">模型路由 provider（配合上面两项生成 --patch）</label>
    <input id="dsprovider" type="text" value="${esc(cfg.provider)}" placeholder="deepseek-account">
    <p class="hint">模型和思考程度都不填就不传 --patch，用 DSH profile 自己的默认（本机是 deepseek-account / deepseek-flash / low）。provider 两条：deepseek-account（账号）/ deepseek-official（API key）；模型：deepseek-flash / deepseek-v4-pro。headless 没有列模型/列会话的命令，所以这里是手填。</p>
  </fieldset>
  <button id="save">保存</button>
</section>
<section class="pg" id="pg-doc" hidden>
  <fieldset><legend>接入说明（喂给 DSH 用）</legend>
    <p class="hint">这一段是给 DSH 自己看的对齐说明：这边怎么调它、实测到哪些行为、想请它确认什么。复制下面整段，贴到 DSH 的对话框里。</p>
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
  const body={dsh_exe:$("dsexe").value,cli_js:$("dscli").value,default_cwd:$("dscwd").value,
    permission_mode:$("dsperm").value,timeout_seconds:Number($("dstimeout").value),
    model:$("dsmodel").value,reasoning:$("dsreason").value,provider:$("dsprovider").value};
  $("save").disabled=true;
  try{
    const r=await fetch("/plugins/agents/dsh/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    j.ok?msg("已保存"):msg("保存失败："+(j.error||"未知"),"#c00");
  }catch(e){msg("保存失败："+e,"#c00");}
  finally{$("save").disabled=false;}
};
function dsshow(t){const el=$("dsout");if(el)el.textContent=t;}
async function dsload(){
  const el=$("dsinfo");
  el.textContent="读取中…";
  try{
    const r=await fetch("/plugins/agents/dsh/status",{method:"POST"});
    const j=await r.json();
    el.textContent=(j.ok?"就绪":"没就绪")+(j.version?" · 版本 "+j.version:"")
      +(j.ok?"":" · exe "+(j.exe_exists?"有":"缺")+" / cli "+(j.cli_exists?"有":"缺"))
      +" · 权限 "+j.permission_mode
      +" · 模型 "+(j.model||"（profile 默认）")+(j.reasoning?" / "+j.reasoning:"");
  }catch(e){el.textContent="读不到："+e;}
}
async function dsrun(){
  const p=$("dsprompt").value.trim();
  if(!p){dsshow("先写一句");return;}
  const b=$("dsrun");b.disabled=true;dsshow("等它说…（DSH 可能要几十秒）");
  try{
    const r=await fetch("/plugins/agents/dsh/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt:p,session_id:($("dssess").value||"").trim()||undefined})});
    const j=await r.json();
    dsshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+(j.text||"")+(j.sessionId?"\\n会话 "+j.sessionId:"")):("失败："+(j.error||"未知")));
    if(j.sessionId)$("dssess").value=j.sessionId;
  }catch(e){dsshow("失败："+e);}
  finally{b.disabled=false;}
  dsload(); dsRuns(); dsJobs();
}
async function dsRuns(){
  const box=$("runs");
  try{
    const r=await fetch("/plugins/agents/dsh/runs",{method:"POST"});
    const j=await r.json();
    if(!j.ok){box.textContent="读取失败";return;}
    if(!j.items.length){box.textContent="还没有跑过。";return;}
    box.innerHTML=j.items.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+(x.ok?"完成":"失败")+' · '+x.seconds+' 秒'+(x.session_id?' · 会话 '+esc(String(x.session_id).slice(0,18))+' <button type="button" class="dssesspick" data-sid="'+esc(String(x.session_id))+'">用这条续聊</button>':"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'+(x.text?'<div style="margin-top:4px">'+esc(String(x.text).slice(0,300))+'</div>':"")+(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,300))+'</div>':"")+'</div>').join("");
  }catch(e){box.textContent="读取失败："+e;}
}
async function dsJobs(){
  const box=$("jobs");
  try{
    const r=await fetch("/plugins/agents/dsh/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    const list=j.in_flight||[];
    if(!list.length){box.textContent="没有在跑的，也没有待验收的。";return;}
    box.innerHTML=list.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+({running:"在跑",finished:"待验收"}[x.state]||x.state)
      +(x.stale?' · <span style="color:#c00">可能挂了</span>':"")+(x.state==="finished"&&x.ok===false?' · <span style="color:#c00">失败</span>':"")
      +(x.seconds!=null?' · '+x.seconds+' 秒':"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'
      +(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,200))+'</div>':"")
      +(x.state==="finished"?' <button type="button" class="dsack" data-id="'+esc(x.id)+'">标已验收</button>':"")+'</div>').join("");
    box.querySelectorAll(".dsack").forEach(b=>b.onclick=async()=>{
      b.disabled=true;
      try{ await fetch("/plugins/agents/dsh/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:b.dataset.id})}); }
      catch(e){ msg("标失败："+e,"#c00"); }
      dsJobs();
    });
  }catch(e){box.textContent="读取失败："+e;}
}
$("dsackall").onclick=async()=>{
  try{ await fetch("/plugins/agents/dsh/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); msg("已标"); }
  catch(e){ msg("标失败："+e,"#c00"); }
  dsJobs();
};
document.querySelectorAll(".dssesspick").forEach(b=>b.onclick=()=>{$("dssess").value=b.dataset.sid;dsshow("已填会话 id，直接点「发」就接着聊");});
$("dscheck").onclick=dsload;
$("dsrun").onclick=dsrun;
dsload();
dsRuns();
dsJobs();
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
  try{ await navigator.clipboard.writeText(t); $("docMsg").textContent="已复制，贴给 DSH 吧"; }
  catch(e){ const r=document.createRange(); r.selectNodeContents($("readmetext")); const sl=getSelection(); sl.removeAllRanges(); sl.addRange(r); $("docMsg").textContent="已选中，按 Ctrl+C"; }
  setTimeout(()=>{$("docMsg").textContent="";},2500);
};
</script></body></html>`);
    },
    { title: "无头 DSH", settings: true },
  );
}
