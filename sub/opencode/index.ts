/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOpenCode as normalize, opencodeCatalog, opencodeRun, opencodeStatus } from "./opencode.ts";
import type { OpenCodeConfig as Config } from "./opencode.ts";
import { makeJobs } from "../../shared/jobs.ts";
import { refreshOpenCodeQuota } from "./quota.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");
const WORK = join(DATA, "work");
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
async function recordRun(prompt: string, r: any, started: number) {
  const ended = Date.now();
  const rec: any = {
    id: runId(started),
    started,
    ended,
    seconds: Number(((ended - started) / 1000).toFixed(1)),
    ok: !!r?.ok,
    prompt: String(prompt ?? "").slice(0, 500),
    text: String(r?.text ?? "").slice(0, 2000),
    error: r?.ok ? undefined : String(r?.error ?? "").slice(0, 500),
    timedOut: r?.timedOut === true ? true : undefined,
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
  await mkdir(WORK, { recursive: true });

  const doRun = async (prompt: string, opts: any) => {
    const live = await liveBegin("opencode", prompt);
    const t0 = Date.now();
    const jobId = runId(t0);
    const wantTimeout = Number(opts?.timeout_seconds);
    // 派出即记账：插件 reload、掉通知都不丢，醒来一看就知道这条还没收尾。
    await ledger.begin(jobId, prompt, {
      timeout_seconds: wantTimeout > 0 ? Math.min(3600, Math.floor(wantTimeout)) : cfg.timeout_seconds,
      session_id: typeof opts?.session_id === "string" && opts.session_id.trim() ? opts.session_id.trim() : undefined,
    });
    try {
      // HTTP 模式下 cwd 是 OpenCode 服务所在机器上的目录；未配置就不传，让服务用自己的默认目录。
      const cwd = typeof opts?.cwd === "string" && opts.cwd.trim() ? opts.cwd.trim() : cfg.default_cwd;
      const t = Number(opts?.timeout_seconds);
      const r = await opencodeRun(cfg, prompt, {
        cwd: cwd || undefined,
        sessionId: typeof opts?.session_id === "string" && opts.session_id.trim() ? opts.session_id.trim() : undefined,
        model: typeof opts?.model === "string" && opts.model.trim() ? opts.model.trim() : undefined,
        agent: typeof opts?.agent === "string" && opts.agent.trim() ? opts.agent.trim() : undefined,
        timeoutSeconds: t > 0 ? Math.min(3600, Math.floor(t)) : cfg.timeout_seconds,
      });
      await recordRun(prompt, r, t0);
      await ledger.finish(jobId, r, { session_id: (r as any)?.session_id });
      return { ...(r as any), job_id: jobId };
    } catch (error: any) {
      await ledger.finish(jobId, { ok: false, error: error?.message ?? String(error) });
      throw error;
    } finally {
      await liveEnd(live);
    }
  };

  ctx.tools.register({
    name: "opencode_status",
    description:
      "看无头 OpenCode 的状态：能否连上 OpenCode HTTP 服务（本机自动发现或 LAN server_url）、服务版本与地址、CLI 回退是否可用、默认模型/agent/权限设置，以及最近几次运行记录。不派活，只查看。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: async () => {
      await reload();
      await refreshOpenCodeQuota(cfg, DATA).catch(() => {}); // 额度只是展示件，失败不吵
      const st = await opencodeStatus(cfg);
      const runs = await listRuns(5);
      return JSON.stringify({ ...st, in_flight: await ledger.inFlight(), recent: runs.map((r) => ({ id: r.id, ok: r.ok, seconds: r.seconds, prompt: r.prompt })) });
    },
  });

  ctx.tools.register({
    name: "opencode_run",
    description:
      "把一件任务交给 OpenCode（本地或局域网 HTTP 服务，支持 Linux/Windows/macOS 的 OpenCode Desktop / opencode serve）跑，同步等结果回来。默认连共享服务，会话在 OpenCode Desktop 里也能看到，用自己的 OpenCode 额度/配置，不占这边上下文。传 session_id 可续聊。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        session_id: { type: "string", description: "接一条已有会话（上次回执里的 session_id），省略则新开" },
        cwd: { type: "string", description: "工作目录（OpenCode 服务所在机器上的路径），省略用设置或服务默认" },
        model: { type: "string", description: "模型 provider/model（可带 #variant），省略用设置或 OpenCode 默认" },
        agent: { type: "string", description: "agent 名称，省略用设置或 OpenCode 默认" },
        timeout_seconds: { type: "integer", description: "最多等几秒，省略用设置的 300" },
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
    name: "opencode_ack",
    description:
      "把 OpenCode 派活台账里已经验收的活标掉：给 id 标那一条，不给就把所有跑完待验收的都标掉。标完 opencode_status 的 in_flight 里就不再出现它们。",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "要标的 job_id（opencode_run 返回的那个），省略则把所有 finished 的都标掉" },
      },
    },
    danger: "safe",
    run: async (args: any) => {
      const id = typeof args?.id === "string" && args.id.trim() ? args.id.trim() : "";
      const done = await ledger.ack(id || undefined);
      return JSON.stringify({ ok: true, acked: done, count: done.length });
    },
  });

  ctx.web.api("/plugins/agents/opencode/jobs", async (_req: any, res: any) => {
    const now = Date.now();
    const jobs = await ledger.list();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, in_flight: await ledger.inFlight(now), items: jobs.slice(0, 12).map((j) => ledger.view(j, now)) }));
  });

  ctx.web.api("/plugins/agents/opencode/jobs/ack", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/opencode/save", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/opencode/status", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      await refreshOpenCodeQuota(cfg, DATA).catch(() => {}); // 额度只是展示件
      body = await opencodeStatus(cfg);
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/opencode/catalog", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      body = await opencodeCatalog(cfg);
    } catch (error: any) {
      body = { ok: false, models: [], agents: [], error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.api("/plugins/agents/opencode/run", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/opencode/runs", async (_req: any, res: any) => {
    const items = await listRuns(12);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, items }));
  });

  ctx.web.page(
    "/plugins/agents/opencode/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      let readme = "";
      try {
        readme = await readFile(join(HERE, "README.md"), "utf8");
      } catch {
        readme = "（sub/opencode/README.md 缺失）";
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 OpenCode</title><link rel="stylesheet" href="/ui/styles.css">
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
.panel-body fieldset>label.check-line{display:flex;align-items:center;gap:8px;margin-top:10px;color:var(--text,#2b2f3a);cursor:pointer}
.panel-body fieldset>label.check-line input[type=checkbox]{width:auto;height:auto;margin:0;flex:none}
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
  <fieldset><legend>OpenCode 后端</legend>
    <p class="hint">走 OpenCode 的 HTTP API（本地 service.json 自动发现，或填写局域网地址）：一句任务进、最终回答出。支持在 WL 容器/Linux 上连本机 OpenCode，或跨局域网连 Windows/macOS/其他机器的 OpenCode Desktop / serve；用 OpenCode 自己的模型配置和额度，支持 session_id 续聊。</p>
    <p class="hint" id="ocinfo">读取中…</p>
    <button id="occheck" type="button">查一次</button>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="ocprompt" type="text" placeholder="比如：只回两个字：收到">
    <label for="ocsess">续聊会话 id（留空新开）</label>
    <input id="ocsess" type="text" placeholder="留空新开；填上次的会话 id 就接着聊">
    <button id="ocrun" type="button">发</button>
    <div id="ocout" class="hint" style="white-space:pre-wrap"></div>
  </fieldset>
  <fieldset><legend>在跑 / 未验收</legend>
    <div id="ocjobs" class="hint">读取中…</div>
    <button id="ocackall" type="button">全部标已验收</button>
    <p class="hint">一条活从派出到验收之间都挂在这儿：<code>running</code> 是派出还没结果（插件 reload 过、通知丢了也会留在这一档），<code>finished</code> 是跑完等你验。超时没回来那条会标出来。</p>
  </fieldset>
  <fieldset><legend>最近几次</legend>
    <div id="runs" class="hint">读取中…</div>
  </fieldset>
</section>
<section class="pg" id="pg-setup" hidden>
  <fieldset><legend>OpenCode HTTP 服务</legend>
    <label for="ocurl">服务地址 server_url（留空自动发现本机服务）</label>
    <input id="ocurl" type="text" value="${esc(cfg.server_url)}" placeholder="局域网示例：http://192.168.1.11:28894；容器本机：http://host.docker.internal:28894">
    <label for="ocpass">HTTP 密码（service.json 里的 password）</label>
    <input id="ocpass" type="password" value="${esc(cfg.password)}" placeholder="留空时若本机有 OpenCode service.json 会自动读取；连局域网/其他机器请填">
    <p class="hint">OpenCode Desktop / <code>opencode serve</code> 的 HTTP 服务地址和密码在本机 <code>~/.config/opencode/service.json</code>（或 <code>~/.local/state/opencode/service.json</code>）里；Basic 用户名固定为 <code>opencode</code>。也可以用环境变量 <code>OPENCODE_SERVER_URL</code> / <code>OPENCODE_SERVER_PASSWORD</code> 提供。</p>
  </fieldset>
  <fieldset><legend>默认值与 CLI 回退</legend>
    <label for="occwd">默认工作目录（OpenCode 服务所在机器上的路径，留空用服务默认）</label>
    <input id="occwd" type="text" value="${esc(cfg.default_cwd)}">
    <div class="row">
      <div><label for="octimeout">最多等（秒）</label><input id="octimeout" type="number" min="5" max="3600" value="${cfg.timeout_seconds}"></div>
      <div><label for="ocmodel">默认模型</label>
        <select id="ocmodel">
          <option value="">（OpenCode 默认）</option>
          ${cfg.model ? `<option value="${esc(cfg.model)}" selected>${esc(cfg.model)}</option>` : ""}
        </select>
      </div>
    </div>
    <label for="ocagent">默认 agent</label>
    <select id="ocagent">
      <option value="">（OpenCode 默认）</option>
      ${cfg.agent ? `<option value="${esc(cfg.agent)}" selected>${esc(cfg.agent)}</option>` : ""}
    </select>
    <p class="hint" id="occatinfo">模型与 agent 下拉选项来自 OpenCode HTTP 接口（<code>/api/model</code>、<code>/api/agent</code>）；地址/密码填好后保存并刷新，即可看到完整目录。</p>
    <div class="row">
      <div><label for="ocperm">权限策略（自动批准）</label>
        <select id="ocperm">
          <option value="auto" ${cfg.auto_approve ? "selected" : ""}>自动批准未明确拒绝的权限（推荐，无头运行）</option>
          <option value="ask" ${!cfg.auto_approve ? "selected" : ""}>不自动批准（遇到权限询问会一直等到超时）</option>
        </select>
      </div>
    </div>
    <label class="check-line" for="ocfallback"><input id="ocfallback" type="checkbox" ${cfg.fallback_cli ? "checked" : ""}> 未配置 server_url 且 HTTP 不可用时回退本机 CLI</label>
    <label for="occli">opencode CLI 路径（仅回退用，留空自动查找）</label>
    <input id="occli" type="text" value="${esc(cfg.cli_path)}" placeholder="留空自动查找（OpenCode Desktop 安装目录 / PATH / 常见目录）">
    <p class="hint">主通道是 HTTP：本机 Linux / Windows / macOS 自动读 service.json 连接本地 OpenCode；部署在 Docker / NAS 时填局域网 server_url + 密码即可跨机控制，无需在容器里安装 OpenCode。回退 CLI 只在没有显式配置 server_url 时生效；显式配置了 server_url 就连那台机器，不会悄悄改跑本机命令。</p>
  </fieldset>
  <button id="save">保存</button>
</section>
<section class="pg" id="pg-doc" hidden>
  <fieldset><legend>接入说明（喂给 OpenCode 用）</legend>
    <p class="hint">这一段是给 OpenCode 自己看的对齐说明：这边怎么调它、实测到哪些行为。复制下面整段，贴到 OpenCode 的对话框里。</p>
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
  const body={server_url:$("ocurl").value,password:$("ocpass").value,cli_path:$("occli").value,default_cwd:$("occwd").value,timeout_seconds:Number($("octimeout").value),
    model:$("ocmodel").value,agent:$("ocagent").value,auto_approve:$("ocperm").value==="auto",fallback_cli:$("ocfallback").checked};
  $("save").disabled=true;
  try{
    const r=await fetch("/plugins/agents/opencode/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    if(j.ok){msg("已保存");ocCatalog();}else msg("保存失败："+(j.error||"未知"),"#c00");
  }catch(e){msg("保存失败："+e,"#c00");}
  finally{$("save").disabled=false;}
};
const attr=(s)=>esc(s).replace(/"/g,"&quot;");
async function ocCatalog(){
  const info=$("occatinfo");
  try{
    const r=await fetch("/plugins/agents/opencode/catalog",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    if(!j.ok){if(info)info.textContent="暂时读不到 OpenCode 模型目录："+(j.error||"未知")+"（仍可保留当前值或手改配置）";return;}
    const mSel=$("ocmodel"), aSel=$("ocagent");
    const curM=mSel.value, curA=aSel.value;
    const models=j.models||[];
    mSel.innerHTML='<option value="">（OpenCode 默认）</option>'+models.map(x=>'<option value="'+attr(x.value)+'">'+esc(x.label)+'</option>').join("");
    if(curM && !models.some(x=>x.value===curM)) mSel.insertAdjacentHTML("beforeend",'<option value="'+attr(curM)+'">'+esc(curM)+'（当前，不在目录）</option>');
    mSel.value=curM||"";
    const agents=j.agents||[];
    aSel.innerHTML='<option value="">（OpenCode 默认）</option>'+agents.map(x=>'<option value="'+attr(x.id)+'">'+esc(x.name+(x.mode?"（"+x.mode+"）":""))+' — '+esc(x.id)+'</option>').join("");
    if(curA && !agents.some(x=>x.id===curA)) aSel.insertAdjacentHTML("beforeend",'<option value="'+attr(curA)+'">'+esc(curA)+'（当前，不在目录）</option>');
    aSel.value=curA||"";
    if(info)info.textContent="已加载 OpenCode 目录："+models.length+" 个模型 · "+agents.length+" 个 agent（来自 "+j.server_url+"）";
  }catch(e){
    if(info)info.textContent="暂时读不到 OpenCode 模型目录："+e+"（仍可保留当前值）";
  }
}
function ocshow(t){const el=$("ocout");if(el)el.textContent=t;}
async function ocload(){
  const el=$("ocinfo");
  el.textContent="读取中…";
  try{
    const r=await fetch("/plugins/agents/opencode/status",{method:"POST"});
    const j=await r.json();
    const srv=j.server;
    el.textContent=(j.ok?"就绪":"没就绪")
      +" · 模式 "+(j.mode||"none")
      +(srv?(" · 服务 "+srv.url+(srv.ok?" 在线":" 不通（"+(srv.error||"")+"）")):" · 未发现本机服务")
      +(j.cli?(" · CLI 回退："+j.cli.path):"")
      +(j.ok?"":" · "+(j.error||"未知原因"))
      +" · 模型 "+((j.config&&j.config.model)||"（OpenCode 默认）");
  }catch(e){el.textContent="读不到："+e;}
}
async function ocrun(){
  const p=$("ocprompt").value.trim();
  if(!p){ocshow("先写一句");return;}
  const b=$("ocrun");b.disabled=true;ocshow("等它说…（OpenCode 可能要几十秒）");
  try{
    const r=await fetch("/plugins/agents/opencode/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt:p,session_id:($("ocsess").value||"").trim()||undefined})});
    const j=await r.json();
    ocshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+(j.text||"")+(j.session_id?"\\n会话 "+j.session_id:"")):("失败："+(j.error||"未知")));
    // 运行记录记在服务端 data/runs；前端不需要额外动作
    if(j.session_id)$("ocsess").value=j.session_id;
  }catch(e){ocshow("失败："+e);}
  finally{b.disabled=false;}
  ocload(); ocRuns(); ocJobs();
}
async function ocJobs(){
  const box=$("ocjobs");if(!box)return;
  try{
    const r=await fetch("/plugins/agents/opencode/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    const list=j.in_flight||[];
    if(!list.length){box.textContent="没有在跑的、也没有待验收的。";return;}
    box.innerHTML=list.map(function(x){
      const tag=x.state==="running"?(x.stale?"在跑（超时没回来，去 runs 里核对）":"在跑"):"待验收";
      return '<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+esc(tag)+' · '+x.seconds+' 秒'
        +(x.ok===true?" · 成功":x.ok===false?" · 失败":"")
        +(x.error?'<div style="color:#c00">'+esc(String(x.error).slice(0,200))+'</div>':"")
        +'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,100))+'</div>'
        +(x.state==="finished"?' <button type="button" class="ocack" data-id="'+esc(x.id)+'">标已验收</button>':"")
        +'</div>';
    }).join("");
    box.querySelectorAll(".ocack").forEach(function(b){
      b.onclick=async function(){
        b.disabled=true;
        try{ await fetch("/plugins/agents/opencode/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:b.dataset.id})}); }catch(e){}
        ocJobs();
      };
    });
  }catch(e){box.textContent="读不到："+e;}
}
if($("ocackall"))$("ocackall").onclick=async()=>{
  try{ await fetch("/plugins/agents/opencode/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); }catch(e){}
  ocJobs();
};

async function ocRuns(){
  const box=$("runs");
  try{
    const r=await fetch("/plugins/agents/opencode/runs",{method:"POST"});
    const j=await r.json();
    if(!j.ok){box.textContent="读取失败";return;}
    if(!j.items.length){box.textContent="还没有跑过。";return;}
    box.innerHTML=j.items.map(x=>'<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+esc(x.id)+'</b> · '+(x.ok?"完成":"失败")+' · '+x.seconds+' 秒'+(x.session_id?' · 会话 '+esc(String(x.session_id).slice(0,18))+' <button type="button" class="ocsesspick" data-sid="'+esc(String(x.session_id))+'">用这条续聊</button>':"")+'<div style="color:#666;margin-top:4px">'+esc(String(x.prompt||"").slice(0,120))+'</div>'+(x.text?'<div style="margin-top:4px">'+esc(String(x.text).slice(0,300))+'</div>':"")+(x.error?'<div style="color:#c00;margin-top:4px">'+esc(String(x.error).slice(0,300))+'</div>':"")+'</div>').join("");
    box.querySelectorAll(".ocsesspick").forEach(b=>b.onclick=()=>{$("ocsess").value=b.dataset.sid;ocshow("已填会话 id，直接点「发」就接着聊");});
  }catch(e){box.textContent="读取失败："+e;}
}
$("occheck").onclick=ocload;
$("ocrun").onclick=ocrun;
ocload();
ocRuns();
ocCatalog();
ocJobs();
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
  try{ await navigator.clipboard.writeText(t); $("docMsg").textContent="已复制，贴给 OpenCode 吧"; }
  catch(e){ const r=document.createRange(); r.selectNodeContents($("readmetext")); const sl=getSelection(); sl.removeAllRanges(); sl.addRange(r); $("docMsg").textContent="已选中，按 Ctrl+C"; }
  setTimeout(()=>{$("docMsg").textContent="";},2500);
};
</script></body></html>`);
    },
    { title: "无头 OpenCode", settings: true },
  );
}
