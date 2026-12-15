/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! WhaleLife「无头代理」父插件
 *
 * 只是个壳：给 sub/ 下每个无头子插件分组，外加一张总览页。
 * 子插件各自注册页面和工具，这里不转发任何调用，也不读它们的配置。
 * 总览里的「最近一次」是直接读各子插件 data/runs 得来的——
 * codex 是 runs/<id>/meta.json，其余三个是 runs/<id>.json，两种都认。
 */
import type { Context } from "whalelife";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUB = join(HERE, "sub");
/** 排在前面的先显示；不在表里的按名字排在后面。 */
const ORDER = ["codex", "dsh", "marvis", "antigravity", "workbuddy"];

type Kid = {
  dir: string;
  name: string;
  description: string;
  version: string;
  last: { at: number; state: string; prompt: string } | null;
};

function parseYaml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

async function readChild(dir: string, folder: string): Promise<Kid | null> {
  try {
    const y = parseYaml(await readFile(join(dir, "plugin.yaml"), "utf8"));
    if (!y.id) return null;
    return {
      dir: folder,
      name: y.name || y.id,
      description: y.description || "",
      version: y.version || "",
      last: await latestRun(dir),
    };
  } catch {
    return null;
  }
}

/** 最近一次运行。两种记法都认：runs/<id>/meta.json（codex）与 runs/<id>.json（其余）。 */
async function latestRun(dir: string): Promise<Kid["last"]> {
  const runs = join(dir, "data", "runs");
  let names: string[];
  try {
    names = await readdir(runs);
  } catch {
    return null;
  }
  let best: Kid["last"] = null;
  for (const n of names) {
    const p = join(runs, n);
    let rec: any = null;
    try {
      const st = await stat(p);
      rec = st.isDirectory()
        ? JSON.parse(await readFile(join(p, "meta.json"), "utf8"))
        : n.endsWith(".json")
          ? JSON.parse(await readFile(p, "utf8"))
          : null;
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    const at = Number(rec.started ?? 0);
    if (!(at > 0) || (best && at <= best.at)) continue;
    const ok = typeof rec.ok === "boolean" ? rec.ok : rec.exit === 0;
    const ended = rec.ended ?? rec.endedAt;
    best = { at, state: !ended ? "在跑" : ok ? "完成" : "失败", prompt: String(rec.prompt ?? "") };
  }
  return best;
}

function clock(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export async function apply(ctx: Context) {
  ctx.web.page(
    "/plugins/agents/",
    async (_req: any, res: any) => {
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      let folders: string[] = [];
      try {
        folders = (await readdir(SUB, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
      } catch {
        /* 没有 sub 就只剩空表 */
      }
      folders.sort((a, b) => {
        const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
      });
      const kids: Kid[] = [];
      for (const f of folders) {
        const k = await readChild(join(SUB, f), f);
        if (k) kids.push(k);
      }
      const card = (k: Kid) =>
        `<div class="kid"><div class="kid-head"><b>${esc(k.name)}</b><span class="kid-ver">v${esc(k.version)}</span>` +
        `<button class="btn small" type="button" data-open="${esc(k.dir)}">打开</button></div>` +
        `<p class="hint">${esc(k.description)}</p>` +
        `<p class="hint">${
          k.last
            ? `最近一次：${clock(k.last.at)} · ${esc(k.last.state)}${k.last.prompt ? ` · 「${esc(k.last.prompt.slice(0, 48))}」` : ""}`
            : "还没有跑过。"
        }</p></div>`;

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头代理</title><link rel="stylesheet" href="/ui/styles.css">
<style>
.kids{display:flex;flex-direction:column;gap:10px;margin-top:8px}
.kid{border:1px solid rgba(127,127,127,.28);border-radius:8px;padding:10px 12px}
.kid-head{display:flex;align-items:center;gap:8px}
.kid-head b{font-size:15px}
.kid-ver{font-size:12px;opacity:.65}
.kid-head button{margin-left:auto}
.kid .hint{margin:4px 0 0}
</style></head><body>
<div class="panel">
<div class="panel-header">
  <strong>无头代理</strong>
  <span id="msg"></span>
  <button class="btn small" id="refresh" type="button">刷新</button>
</div>
<div class="panel-body">
<fieldset><legend>子插件</legend>
  <p class="hint">每个无头是一个子插件，各自有页面、设置和「最近几次」。点「打开」进它自己的页。</p>
  <div class="kids">${kids.length ? kids.map(card).join("") : '<p class="hint">sub/ 下没有子插件。</p>'}</div>
</fieldset>
<fieldset><legend>怎么用</legend>
  <p class="hint">派活直接调工具：<code>codex_run</code>（后台起，跑完通知）、<code>dsh_run</code>、<code>marvis_run</code>、<code>antigravity_run</code>（同步等结果）。每条工具的名字和参数在各自的设置页和 README 里。</p>
  <p class="hint">要新接一个无头：照 <code>sub/codex</code> 的形状在 <code>sub/</code> 下建一个子插件（<code>plugin.yaml</code> + <code>index.ts</code>），再把它加到本插件 <code>plugin.yaml</code> 的 <code>sub:</code> 列表里。总览页会自动多出它那一张卡。</p>
</fieldset>
</div>
</div>
<script>
document.getElementById("refresh").onclick=function(){location.reload();};
document.querySelectorAll("[data-open]").forEach(function(b){
  b.onclick=function(){
    var name=b.getAttribute("data-open");
    try{ top.location.hash="plugin:"+encodeURIComponent("agents/"+name); }
    catch(e){ location.href="/plugins/agents/"+name+"/"; }
  };
});
</script></body></html>`);
    },
    { title: "无头代理", settings: true, navigation: true },
  );
}
