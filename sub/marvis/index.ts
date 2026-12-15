/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { marvisAsk, marvisStatus, normalizeMarvis as normalize } from "./marvis.ts";
import type { MarvisConfig as Config } from "./marvis.ts";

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

  ctx.tools.register({
    name: "marvis_status",
    description:
      "看 Marvis 后端的现状：装在哪、什么版本、它的网关 token 能不能从日志里读到、连不连得上、还剩多少额度。不起会话、不发消息。",
    schema: { type: "object", properties: {}, required: [] },
    danger: "safe",
    run: async () => {
      await reload();
      return JSON.stringify(await marvisStatus(cfg));
    },
  });

  ctx.tools.register({
    name: "marvis_run",
    description:
      "让 Marvis 干一件轻活，同步等它说完（翻译、总结、改写这类）。它跑在本机那个桌面 agent 里，用它的额度，不占这边的上下文。跟 codex_run 不同：这个是等结果回来，不是后台跑。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        conversation_id: { type: "string", description: "接某个已有对话，省略用最近一条" },
        timeout_seconds: { type: "integer", description: "最多等几秒，默认按配置的 90" },
      },
      required: ["prompt"],
    },
    danger: "ask",
    run: async (args: any) => {
      await reload();
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) return JSON.stringify({ ok: false, error: "prompt 不能为空" });
      const live = await liveBegin("marvis", prompt);
      try {
        const use: Config = {
          ...cfg,
          conversation_id:
            typeof args?.conversation_id === "string" && args.conversation_id.trim()
              ? args.conversation_id.trim()
              : cfg.conversation_id,
        };
        const t = Number(args?.timeout_seconds);
        if (t > 0) use.timeout_seconds = Math.min(300, Math.floor(t));
        const r = await marvisAsk(use, prompt);
        if (r.ok && r.version && r.version !== cfg.version_seen) {
          cfg = { ...cfg, version_seen: r.version };
          try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响这次回答 */ }
        }
        return JSON.stringify(r);
      } finally { await liveEnd(live); }
    },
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
      const use: Config = t > 0 ? { ...cfg, timeout_seconds: Math.min(300, Math.floor(t)) } : cfg;
      const r = await marvisAsk(use, prompt);
      if (r.ok && r.version && r.version !== cfg.version_seen) {
        cfg = { ...cfg, version_seen: r.version };
        try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响 */ }
      }
      return reply(200, r);
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/marvis/", async (_req: any, res: any) => {
    await reload();
    let body: any;
    try {
      body = await marvisStatus(cfg);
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
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 Marvis</title><link rel="stylesheet" href="/ui/styles.css"></head><body>
<div class="panel">
<div class="panel-header">
  <strong>无头 Marvis</strong>
  <span id="msg"></span>
</div>
<div class="panel-body">
<section class="pg" id="pg-marvis">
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
</section>
  <fieldset><legend>Marvis</legend>
    <label for="mvinstdir">安装目录</label>
    <input id="mvinstdir" type="text" value="${esc(cfg.install_dir)}" placeholder="D:\\Marvis\\Application">
    <p class="hint">下面按版本号分子目录，自动取最新那个；它升级换了版本号也能跟上。</p>
    <div class="row">
      <div><label for="mvport">网关端口</label><input id="mvport" type="number" min="0" max="65535" value="${cfg.port}"></div>
      <div><label for="mvtimeout">最多等（秒）</label><input id="mvtimeout" type="number" min="5" max="300" value="${cfg.timeout_seconds}"></div>
    </div>
    <p class="hint">端口填 0 就按日志里报的来。</p>
    <label for="mvtoken">token（一般不用填）</label>
    <input id="mvtoken" type="text" value="${esc(cfg.token)}" placeholder="留空自动从日志里捞，它每次启动都会换">
    <label for="mvconv">固定对话 id</label>
    <input id="mvconv" type="text" value="${esc(cfg.conversation_id)}" placeholder="留空用最近一条">
    <p class="hint">上次连通的版本：${esc(cfg.version_seen || "（还没连过）")}。对不上就说明 Marvis 升级过，协议可能要重摸。</p>
  </fieldset>
  <button id="save">保存</button>
</div>
</div>
<script>
const $=(id)=>document.getElementById(id);
const msg=(t,c)=>{const el=$("msg");el.textContent=t;el.style.color=c||"#0a6";setTimeout(()=>{if(el.textContent===t)el.textContent=""},3000);};
$("save").onclick=async()=>{
  const body={install_dir:$("mvinstdir").value,port:Number($("mvport").value),timeout_seconds:Number($("mvtimeout").value),token:$("mvtoken").value,conversation_id:$("mvconv").value};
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
}
if($("mvcheck"))$("mvcheck").onclick=mvload;
if($("mvrun"))$("mvrun").onclick=mvrun;
if($("pg-marvis"))mvload();
</script></body></html>`);
    },
    { title: "无头 Marvis", settings: true },
  );
}
