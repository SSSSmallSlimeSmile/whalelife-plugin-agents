/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from "whalelife";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { workbuddyStatus, workbuddyProbe, normalizeWorkBuddy as normalize } from "./workbuddy.ts";
import type { WorkBuddyConfig as Config } from "./workbuddy.ts";
import { workbuddyServeStart, workbuddyServeStatus, workbuddyServeStop } from "./workbuddy-serve.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");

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
      if (action === "status") return reply(200, await workbuddyStatus(cfg));
      if (action === "probe") {
        const prompt = String(body?.prompt ?? "回答两个字：收到").slice(0, 2000);
        const r: any = await workbuddyProbe(cfg, prompt);
        if (r.ok && r.version && r.version !== cfg.version_seen) {
          cfg = { ...cfg, version_seen: r.version };
          try { await ctx.config.save("config.json", cfg); } catch { /* 存不下不影响 */ }
        }
        return reply(200, r);
      }
      if (action === "login") {
        const info = await workbuddyServeStart(cfg, DATA, cfg.port || 8765);
        return reply(info.ok ? 200 : 502, info);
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

  ctx.web.page(
    "/plugins/agents/workbuddy/",
    async (_req: any, res: any) => {
      await reload();
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 WorkBuddy</title><link rel="stylesheet" href="/ui/styles.css"></head><body>
<div class="panel">
<div class="panel-header">
  <strong>无头 WorkBuddy</strong>
  <span id="msg"></span>
</div>
<div class="panel-body">
<section class="pg" id="pg-workbuddy">
  <fieldset><legend>WorkBuddy（CodeBuddy CLI）</legend>
    <p class="hint">腾讯那个桌面 agent 自带的官方 CLI。<code>-p</code> 一句一问、标准事件流，用自己账号的额度。比 Marvis 那条抠 token 走私有 WebSocket 的路稳。</p>
    <p class="hint" id="wbinfo">读取中…</p>
    <div class="row">
      <div><button id="wblogin" type="button">起登录页</button></div>
      <div><button id="wbstop" type="button">停掉</button></div>
      <div><button id="wbcheck" type="button">查一次</button></div>
    </div>
    <p class="hint">「起登录页」会在本机起它自带的 <code>--serve</code>（127.0.0.1:8765），把带密码的地址抓出来给你。用浏览器打开那个地址，在里面登录一次，凭据就落到 <code>~/.codebuddy</code>，之后「试一句」就能用。</p>
    <div id="wburl" class="hint"></div>
  </fieldset>
  <fieldset><legend>试一句</legend>
    <input id="wbprompt" type="text" placeholder="比如：用一句话说明什么是哈希表">
    <button id="wbprobe" type="button">发</button>
    <div id="wbout" class="hint"></div>
  </fieldset>
</section>
  <fieldset><legend>WorkBuddy</legend>
    <label for="wbhome">安装根目录</label>
    <input id="wbhome" type="text" value="${esc(cfg.home)}" placeholder="D:\\WorkBuddy">
    <p class="hint">下面按版本号分子目录，自动取最新那个；它升级换了版本号也能跟上。</p>
    <label for="wbnode">node.exe（留空自动扫）</label>
    <input id="wbnode" type="text" value="${esc(cfg.node_exe)}" placeholder="留空从 ~/.workbuddy/binaries/node/versions 找">
    <label for="wbcli">CLI 入口（留空自动扫）</label>
    <input id="wbcli" type="text" value="${esc(cfg.cli_js)}" placeholder="留空从 <安装根>/versions/*/resources/app.asar.unpacked/cli/bin/codebuddy 找">
    <div class="row">
      <div><label for="wbport">登录页端口</label><input id="wbport" type="number" min="1024" max="65535" value="${cfg.port}"></div>
    </div>
    <p class="hint">上次验通的版本：${esc(cfg.version_seen || "（还没连过）")}。对不上说明它升级过。</p>
  </fieldset>
  <button id="save">保存</button>
</div>
</div>
<script>
const $=(id)=>document.getElementById(id);
const msg=(t,c)=>{const el=$("msg");el.textContent=t;el.style.color=c||"#0a6";setTimeout(()=>{if(el.textContent===t)el.textContent=""},3000);};
$("save").onclick=async()=>{
  const body={home:$("wbhome").value,node_exe:$("wbnode").value,cli_js:$("wbcli").value,port:Number($("wbport").value)};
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
    if(!j.ok||!j.found){el.textContent="读不到："+(j.error||"没找到");return;}
    el.textContent="CLI "+(j.cli_version||j.version||"?")+" · 登录状态还没验，点「试一句」看看"
      +(j.version_changed?" · 它从 "+j.version_changed.from+" 变成了 "+j.version_changed.to:"");
  }catch(e){el.textContent="读不到："+e;}
}
if($("wbcheck"))$("wbcheck").onclick=wbload;
const wbshowUrl=(j)=>{
  const box=$("wburl");if(!box)return;
  if(!j||!j.url){box.innerHTML=j&&j.error?("起不来："+j.error):"登录页没在跑。";return;}
  box.innerHTML="登录页：<a href='" + j.url + "' target='_blank' rel='noreferrer'>" + j.url.replace(/[?]password=.*/, "?password=…") + "</a>"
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
  try{const j=await wbpost({action:"probe",prompt:p});wbshow(j.ok?((j.seconds?"("+j.seconds+"s) ":"")+j.text):("失败："+(j.error||"未知")));}
  catch(e){wbshow("失败："+e);}finally{$("wbprobe").disabled=false;}
};
if($("pg-workbuddy"))wbload();
</script></body></html>`);
    },
    { title: "无头 WorkBuddy", settings: true },
  );
}
