/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityAsk, antigravityStatus, normalizeAntigravity as normalize } from "./antigravity.ts";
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
    const live = await liveBegin("antigravity", prompt);
    try {
      const use: Config = { ...cfg };
      if (typeof args?.model === "string" && args.model.trim()) use.model = args.model.trim();
      const t = Number(args?.timeout_seconds);
      if (t > 0) use.timeout_seconds = Math.min(1800, Math.floor(t));
      const r = await antigravityAsk(use, prompt);
      if (r.ok && r.version && r.version !== cfg.version_seen) {
        cfg = { ...cfg, version_seen: r.version };
        try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响这次回答 */ }
      }
      return r;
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
      return JSON.stringify(await antigravityStatus(cfg));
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
    let body: any;
    try {
      body = await antigravityStatus(cfg);
    } catch (error: any) {
      body = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });

  ctx.web.page(
    "/plugins/agents/antigravity/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 Antigravity</title><link rel="stylesheet" href="/ui/styles.css"></head><body>
<div class="panel">
<div class="panel-header">
  <strong>无头 Antigravity</strong>
  <span id="msg"></span>
</div>
<div class="panel-body">
  <fieldset><legend>Antigravity 后端</legend>
    <p class="hint" id="aginfo">读取中…</p>
    <button id="agcheck" type="button">查一次</button>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="agprompt" type="text" placeholder="写下要交给 Antigravity 的任务">
    <button id="agrun" type="button">发</button>
    <div id="agout" class="hint" style="white-space:pre-wrap"></div>
  </fieldset>
  <fieldset><legend>设置</legend>
    <label for="install_dir">安装目录</label>
    <input id="install_dir" type="text" value="${esc(cfg.install_dir)}">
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
</div>
</div>
<script>
const $=(id)=>document.getElementById(id);
const msg=(t,c)=>{const el=$("msg");el.textContent=t;el.style.color=c||"#0a6";setTimeout(()=>{if(el.textContent===t)el.textContent=""},3000);};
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
    const r=await fetch("/plugins/agents/antigravity/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({prompt:p})});
    const j=await r.json();
    agshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+j.answer):("失败："+(j.error||"未知")));
  }catch(e){agshow("失败："+e);}
  finally{b.disabled=false;}
}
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
$("agcheck").onclick=agload;
$("agrun").onclick=agrun;
agload();
</script></body></html>`);
    },
    { title: "无头 Antigravity", settings: true },
  );
}
