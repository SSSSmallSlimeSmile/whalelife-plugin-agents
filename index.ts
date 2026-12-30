/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! WhaleLife「无头代理」父插件
 *
 * 壳 + 两个跨家的口：agents_ack（台账标验收）、agents_status（六家状态合一）。
 * 别的一律不转发，也不改子插件的配置——status 只是懒加载各家的纯函数来读一眼。
 * 总览里的「最近一次」是直接读各子插件 data/runs 得来的——
 * codex 是 runs/<id>/meta.json，其余三个是 runs/<id>.json，两种都认。
 */
import type { Context } from "whalelife";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatQuota, readQuota } from "./shared/quota.ts";
import { makeJobs } from "./shared/jobs.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUB = join(HERE, "sub");
/** 宿主根：本插件在 <宿主>/plugins/agents，往上两级。 */
const HOST = join(HERE, "..", "..");
const PLUGS = join(HOST, "plugins");
/** 独立安装的无头插件约定：自己目录里放这个名字，导出 card 和 status()。
 *  父插件扫到就接上——不 import 对方发布包以外的路径，也不要求父母同仓。 */
const EXT_FILE = "agents-adapter.ts";
/** 排在前面的先显示；不在表里的按名字排在后面。 */
const ORDER = ["codex", "dsh", "opencode", "marvis", "antigravity", "workbuddy"];
/** 卡片上的色块字与工具名（工具名只是展示用，真实注册在各自子插件里）。 */
const META: Record<string, { icon: string; color: string; tools: string }> = {
  codex: { icon: "C", color: "#6158d9", tools: "agents_status(agent=codex) · codex_run · codex_tail · codex_read · codex_stop" },
  dsh: { icon: "D", color: "#2b7cd3", tools: "agents_status(agent=dsh) · dsh_run" },
  marvis: { icon: "M", color: "#e08a1e", tools: "agents_status(agent=marvis) · marvis_run" },
  antigravity: { icon: "A", color: "#c0562d", tools: "agents_status(agent=antigravity) · antigravity_run" },
  workbuddy: { icon: "W", color: "#2d9d78", tools: "agents_status(agent=workbuddy) · workbuddy_run" },
  opencode: { icon: "O", color: "#2f3437", tools: "agents_status(agent=opencode) · opencode_run" },
};

type Kid = {
  dir: string;
  /** 点「打开」跳哪儿：同仓是 agents/<name>，独立插件是它自己的 id。 */
  open: string;
  name: string;
  description: string;
  version: string;
  last: { at: number; state: string; prompt: string } | null;
  /** 额度那一行的文字（「额度 5h 剩 82% · 7d 剩 86% · plus」/「积分 474.57」）；没有来源就是 null。 */
  quota: string | null;
};

/** workbuddy 的积分在 buddy-credits 插件那里（它每查到一次余额就往 history.json 追一条采样）。
 *  只读那两份文件；没装 / 没采过就回 null。 */
async function buddyCredits(): Promise<string | null> {
  try {
    const root = join(HERE, "..", "buddy-credits", "data");
    const cfg = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
    const id = Array.isArray(cfg?.accounts) && cfg.accounts[0]?.id ? String(cfg.accounts[0].id) : "";
    const hist = JSON.parse(await readFile(join(root, "history.json"), "utf8"));
    const arr: any[] = (id && Array.isArray(hist?.[id]) ? hist[id] : Object.values(hist ?? {}).find((x: any) => Array.isArray(x)) as any[]) ?? [];
    const last = arr.length ? arr[arr.length - 1] : null;
    if (!last || typeof last.total !== "number") return null;
    return `积分 ${last.total}`;
  } catch {
    return null;
  }
}

async function quotaOf(dir: string, folder: string): Promise<string | null> {
  const own = formatQuota(await readQuota(join(dir, "data")));
  if (own) return own;
  if (folder === "workbuddy") {
    const shared = await buddyCredits();
    if (shared) return shared;
  }
  return null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** 一家的家目录：同仓 sub/<name> 优先；其次独立安装的 plugins/<id>（自带 agents-adapter.ts）。
 *  拆库就是把人从 sub/ 挪到 plugins/，这里不用改。 */
async function homeOf(name: string): Promise<{ id: string; dir: string; external: boolean } | null> {
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return null;
  for (const cand of [key, key.replace(/^headless-/, "")]) {
    const inner = join(SUB, cand);
    if (await exists(join(inner, "plugin.yaml"))) return { id: "agents/" + cand, dir: inner, external: false };
  }
  for (const cand of [key, "headless-" + key]) {
    const dir = join(PLUGS, cand);
    if (await exists(join(dir, EXT_FILE))) return { id: cand, dir, external: true };
  }
  return null;
}

/** 独立安装、且声明了 agents-adapter.ts 的插件 id。 */
async function externalNames(): Promise<string[]> {
  const out: string[] = [];
  let dirs: any[] = [];
  try {
    dirs = await readdir(PLUGS, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of dirs) {
    if (!e.isDirectory()) continue;
    if (await exists(join(PLUGS, e.name, EXT_FILE))) out.push(e.name);
  }
  return out;
}

/** 现在接得上的全部名字：同仓 sub/ 的 + 独立安装的；ORDER 决定先后。 */
async function allNames(): Promise<string[]> {
  let inner: string[] = [];
  try {
    inner = (await readdir(SUB, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    /* 没有 sub 就只剩独立安装的 */
  }
  const names = new Set<string>(inner);
  for (const n of await externalNames()) names.add(n);
  return [...names].sort((a, b) => {
    const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
}

async function readChild(dir: string, folder: string, openTo: string): Promise<Kid | null> {
  try {
    const y = parseYaml(await readFile(join(dir, "plugin.yaml"), "utf8"));
    if (!y.id) return null;
    return {
      dir: folder,
      open: openTo,
      name: y.name || y.id,
      description: y.description || "",
      version: y.version || "",
      last: await latestRun(dir),
      quota: await quotaOf(dir, folder),
    };
  } catch {
    return null;
  }
}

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
    // 超时 ≠ 失败：只是"没等到"，结果未知（antigravity / opencode 的长活常这样，事后还能从
    //  它们自己的会话记录里捞到回答）。单独标出来，别让人以为活干砸了。
    // 老记录没有 timedOut 字段（这次才补上），按 error 文案兜一刀，别让历史的超时一直挂着"失败"。
    const timedOut =
      rec.timedOut === true ||
      rec.timed_out === true ||
      (typeof rec.error === "string" && /没等到|等满/.test(rec.error));
    best = { at, state: !ended ? "在跑" : ok ? "完成" : timedOut ? "超时" : "失败", prompt: String(rec.prompt ?? "") };
  }
  return best;
}

function clock(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function inFlightOf(name: string): Promise<any[]> {
  try {
    const home = await homeOf(name);
    if (!home) return [];
    return await makeJobs(join(home.dir, "data", "jobs")).inFlight();
  } catch {
    return [];
  }
}

/** 一家一家的深查。每一家（同仓的、独立装的）都只经自己的 agents-adapter.ts 说话：
 *  父插件不 import 人家的实现，只调用约定的 status()。拆库就是搬目录，这里不用改。 */
async function deepStatus(name: string): Promise<any> {
  const home = await homeOf(name);
  const jobs = await inFlightOf(name);
  const last = await latestRun(home ? home.dir : join(SUB, name));
  if (!home) {
    const half = await exists(join(SUB, name));
    return {
      ok: false,
      error: half ? `目录在，但缺 plugin.yaml：${join(SUB, name)}（没装上或装坏了）` : `不认识 ${name}`,
      in_flight: jobs,
      last,
    };
  }
  try {
    const m: any = await import(pathToFileURL(join(home.dir, EXT_FILE)).href);
    return { ...(await m.status()), in_flight: jobs, last };
  } catch (error: any) {
    return { ok: false, error: error?.message ?? String(error), in_flight: jobs, last };
  }
}

/** 叫不出名的原因：压根没有，还是目录在、缺关键文件（半装 / 没适配）。 */
async function whyNot(name: string): Promise<string> {
  const key = String(name ?? "").trim().toLowerCase();
  const list = (await allNames()).join(" / ");
  const inner = join(SUB, key);
  if (await exists(inner)) return `目录在，但缺 plugin.yaml：${inner}（没装上或装坏了）；可选：${list}`;
  const ext = join(PLUGS, key);
  if (await exists(ext)) return `目录在，但缺 ${EXT_FILE}：${ext}（这一家还没适配父插件）；可选：${list}`;
  return `不认识 ${name}；可选：${list}`;
}

export async function apply(ctx: Context) {

  // 拆库之后，独立安装的那几家（比如 plugins/opencode）用 depends: [agents] 表示
  // 「要有这个父插件才跑」。宿主的 depends 只认 ctx.provide 出去的服务名，
  // 插件 id 本身不算服务，所以这里把父插件挂成名字就叫 agents 的服务。
  ctx.provide("agents", { id: "agents", ready: true });

  // 六家的派活台账本来每家各注册一个 xxx_ack，光名字就占六条工具位。
  // 合成的这一个等价于原来那六个：给 agent 就只动那一家，不给就六家一起。
  // 各家的页面按钮走的还是自己的 HTTP 端点，不经过这里。
  ctx.tools.register({
    name: "agents_ack",
    description:
      "把派活台账里已验收的活标掉。agent 指定一家（省略＝六家全标），id 指定一条（省略＝该家所有跑完待验收的）。",
    schema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "哪一家；省略 = 六家都标" },
        id: { type: "string", description: "要标的 job_id（xxx_run 返回的那个）；省略 = 把那家所有 finished 的都标掉" },
      },
    },
    danger: "safe",
    run: async (args: any) => {
      const who = String(args?.agent ?? "").trim().toLowerCase();
      const id = String(args?.id ?? "").trim();
      if (who && !(await homeOf(who))) {
        return JSON.stringify({ ok: false, error: await whyNot(who) });
      }
      const targets = who ? [who] : await allNames();
      const acked: Record<string, string[]> = {};
      const skipped: string[] = [];
      for (const name of targets) {
        const home = await homeOf(name);
        if (!home) {
          skipped.push(name);
          continue;
        }
        const board = makeJobs(join(home.dir, "data", "jobs"));
        acked[name] = await board.ack(id || undefined);
      }
      const count = Object.values(acked).reduce((n, x) => n + x.length, 0);
      return JSON.stringify({ ok: true, acked, count, ...(skipped.length ? { skipped } : {}) });
    },
  });

  // 六家原本各注册一个 xxx_status，光名字就占六条工具位、描述还长。
  // 合成一条：不给 agent 就六家一起给摘要，给 agent 就返回那一家完整的。
  // 细节仍然在人家自己的模块里，这里只是替它开门。
  ctx.tools.register({
    name: "agents_status",
    description:
      "看无头代理状态：在跑什么、最近一次如何。省略 agent＝六家摘要；给 agent＝那一家详细（装没装、版本、额度、in_flight）。不派活。",
    schema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "codex / dsh / opencode / marvis / antigravity / workbuddy；省略＝六家摘要" },
      },
    },
    danger: "safe",
    run: async (args: any) => {
      const who = String(args?.agent ?? "").trim().toLowerCase();
      if (who && !(await homeOf(who))) {
        return JSON.stringify({ ok: false, error: await whyNot(who) });
      }
      if (who) return JSON.stringify({ ok: true, agent: who, ...(await deepStatus(who)) });
      const agents: Record<string, any> = {};
      for (const name of await allNames()) {
        const d = await deepStatus(name);
        agents[name] = {
          ok: d.ok !== false,
          last: d.last ? `${clock(d.last.at)} ${d.last.state}` : "没跑过",
          in_flight: (d.in_flight ?? []).length,
          ...(d.ok === false ? { error: d.error } : {}),
        };
      }
      return JSON.stringify({ ok: true, agents });
    },
  });

  ctx.web.page(
    "/plugins/agents/",
    async (_req: any, res: any) => {
      try {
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
      const broken: string[] = [];
      for (const f of folders) {
        const k = await readChild(join(SUB, f), f, "agents/" + f);
        if (k) kids.push(k);
        else broken.push(f);
      }
      // 独立安装的无头也列进来：点「打开」走它自己的页，不经过这里。
      for (const f of await externalNames()) {
        if (kids.some((k) => k.open === f)) continue;
        const k = await readChild(join(PLUGS, f), f, f);
        if (k) kids.push(k);
      }
      const card = (k: Kid) => {
        const m = META[k.dir] ?? { icon: k.dir.slice(0, 1).toUpperCase(), color: "#7a7f8d", tools: "" };
        const st = k.last
      ? k.last.state === "完成" ? "st-ok"
        : k.last.state === "在跑" ? "st-run"
        : k.last.state === "超时" ? "st-wait"
        : "st-fail"
      : "";
        return (
          `<div class="kid">` +
          `<div class="kid-ico" style="background:${m.color}">${esc(m.icon)}</div>` +
          `<div class="kid-main">` +
          `<div class="kid-head"><b>${esc(k.name)}</b><span class="kid-ver">v${esc(k.version)}</span>` +
          (k.last ? `<span class="kid-state ${st}">${esc(k.last.state)}</span>` : "") +
          `<button class="btn small kid-open" type="button" data-open="${esc(k.open)}">打开</button></div>` +
          `<p class="kid-desc">${esc(k.description)}</p>` +
          (m.tools ? `<p class="kid-tools">${esc(m.tools)}</p>` : "") +
          `<p class="kid-last">${
            k.last
              ? `最近一次：${clock(k.last.at)} · ${esc(k.last.state)}${k.last.prompt ? ` · 「${esc(k.last.prompt.slice(0, 48))}」` : ""}`
              : "还没有跑过。"
          }</p>` +
          (k.quota ? `<p class="kid-quota">${esc(k.quota)}</p>` : "") +
          `</div></div>`
        );
      };

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头代理</title><link rel="stylesheet" href="/ui/styles.css">
<style>
.kids{display:flex;flex-direction:column;gap:10px;margin-top:8px}
.kid{display:flex;gap:12px;align-items:flex-start;border:1px solid rgba(127,127,127,.28);border-radius:10px;padding:12px 14px;background:var(--surface,#fff)}
.kid-ico{flex:none;width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700;color:#fff}
.kid-main{flex:1;min-width:0}
.kid-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kid-head b{font-size:15px}
.kid-ver{font-size:12px;opacity:.65}
.kid-state{font-size:11px;line-height:18px;padding:0 7px;border-radius:999px}
.st-ok{background:rgba(45,157,120,.14);color:#2d9d78}
.st-fail{background:rgba(200,60,60,.14);color:#c0392b}
.st-run{background:rgba(200,140,30,.16);color:#b0761b}
.st-wait{background:rgba(200,140,30,.16);color:#b0761b}
.kid-open{margin-left:auto}
.kid-desc{margin:4px 0 0;font-size:13px}
.kid-tools{margin:4px 0 0;font-size:12px;opacity:.6;font-family:ui-monospace,Consolas,monospace}
.kid-last{margin:4px 0 0;font-size:12px;opacity:.72}
.kid-quota{margin:4px 0 0;font-size:12px;font-weight:600;color:#2d9d78}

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
  <strong>无头代理</strong>
  <span class="hint" style="margin-left:8px">${kids.length} 个子插件${broken.length ? ` · ${broken.length} 个半个装` : ""}</span>
  <span id="msg"></span>
  <button class="btn small" id="refresh" type="button">刷新</button>
</div>
<div class="panel-body">
<fieldset><legend>子插件</legend>
  <p class="hint">每个无头是一个子插件，各自有页面（运行 / 设置 / 接入说明）和「最近几次」。点「打开」进它自己的页。</p>
  <div class="kids">${kids.length ? kids.map(card).join("") : '<p class="hint">还没接上任何无头。</p>'}${broken.map((b) => `<div class="kid"><div class="kid-ico" style="background:#c0392b">!</div><div class="kid-main"><div class="kid-head"><b>${esc(b)}</b><span class="kid-state st-fail">半个装</span></div><p class="kid-desc">目录在，但缺 plugin.yaml（没装上或装坏了）。删掉这个目录，或用正确的包重装一次。</p></div></div>`).join("")}</div>
</fieldset>
<fieldset><legend>怎么用</legend>
  <p class="howto">派活：<code>codex_run</code>（后台起，跑完通知）、<code>dsh_run</code> / <code>opencode_run</code> / <code>marvis_run</code> / <code>antigravity_run</code> / <code>workbuddy_run</code>（同步等结果）。查状态只有一条 <code>agents_status</code>：不给 agent 看各家摘要，给 agent 看那一家详细。台账标验收用 <code>agents_ack</code>。</p>
  <p class="howto">每家可以单独发包：包内 <code>id</code> 写 <code>agents/&lt;名字&gt;</code>，装上就落在 <code>plugins/agents/sub/&lt;名字&gt;</code>，本页自动多出它那一张卡；没装的那家不出现，也不报错。父包只带 dsh、marvis。新接一家：照 <code>sub/codex</code> 的形状建（<code>plugin.yaml</code> + <code>index.ts</code> + <code>agents-adapter.ts</code> + <code>README.md</code>），<code>depends</code> 写上 <code>agents</code>，并把它加进本插件 <code>plugin.yaml</code> 的 <code>sub:</code> 列表。升级完要 reload 本插件，否则版本号还是旧的。</p>
</fieldset>
</div>
</div>
<script>
document.getElementById("refresh").onclick=function(){location.reload();};
document.querySelectorAll("[data-open]").forEach(function(b){
  b.onclick=function(){
    var name=b.getAttribute("data-open");
    try{ top.location.hash="plugin:"+encodeURIComponent(name); }
    catch(e){ location.href="/plugins/agents/"+name+"/"; }
  };
});
</script></body></html>`);
      } catch (e: any) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("无头代理页出错：" + (e?.message ?? String(e)));
        }
      }
    },
    { title: "无头代理", settings: true, navigation: true },
  );
}
