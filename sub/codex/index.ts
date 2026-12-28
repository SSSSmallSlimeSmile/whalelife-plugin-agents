/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! WhaleLife「无头 Codex」插件
 *
 * 让 Codex 在后台跑一件事，不弹窗口、不模拟键盘、不截图。
 * 走 `codex exec`——它本来就是非交互的命令行入口，之前绕的那一大圈
 * （SetForegroundWindow + SendKeys + 截屏确认）完全是白费。
 *
 * 六条实测出来、写死在代码里的坑：
 * 1. `Start-Process -ArgumentList` 不做引号保护，带空格的 prompt 会被拆成好几个参数。
 *    这里用 node 的 spawn 传数组，没有这问题。
 * 2. stdin 必须给（stdio[0] = "ignore"）。不给就一直停在
 *    「Reading additional input from stdin...」，90 秒都不动 —— 早期那次
 *    「codex 120 秒没返回」就是这个，不是它慢。
 * 3. 可执行文件路径带版本号（26.1117 → 26.1120），写死会烂。从 Get-AppxPackage
 *    拿 InstallLocation，装了新版自动跟上。
 * 4. `WindowsApps` 目录读不了（列目录被拒），但已知的具体路径能访问。
 * 5. cwd 必须是独立目录。放在 WhaleLife 仓库里，Codex 会一路往上找到 AGENTS.md，
 *    把整份内容当指令喂进上下文 —— 上次它直接把那份东西念出来当回答。
 * 6. `--json` 输出的第一行就是 {"type":"thread.started","thread_id":...}，
 *    线程 id 从这儿取，不用去翻 sessions 目录。
 *
 * 关于「连你 GUI 那个 server」：GUI 起的 app-server 没带 --listen，
 * 没有端口可连，所以 server_url 现在填了也没东西接。真正管用的是线程共享 ——
 * 两边读写同一个 ~/.codex/sessions，无头跑完的线程在 GUI 列表里能打开、能接着聊。
 */
import type { Context } from "whalelife";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, open, readFile, writeFile, readdir, rm, stat } from "node:fs/promises";
import { createWriteStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { IS_MAC, IS_WINDOWS, executableFile, findExecutable, isAlive, killTree, manualKillHint, procInfo } from "../../shared/platform.ts";
import { writeQuota } from "../../shared/quota.ts";
import { wakeNotify } from "../../shared/notify.ts";
import { makeJobs } from "../../shared/jobs.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");
const RUNS = join(DATA, "runs");

type Sandbox = "read-only" | "workspace-write";
/** 审批策略。非交互执行没人能点批准，默认给 never，否则一律卡死。 */
type Approval = "never" | "on-request" | "on-failure" | "untrusted";

/** codex exec -c model_reasoning_effort= 的候选档位（各模型支持的是其子集，见 ~/.codex/models_cache.json）。 */
const REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

/** Codex 的模型目录（codex debug models）。只取 visibility=list 的，缓存 5 分钟。 */
type ModelInfo = { slug: string; display: string; defaultReasoning: string; efforts: string[] };
let catalogCache: { at: number; exe: string; list: ModelInfo[] } | null = null;
function readModelCatalog(exePath: string): ModelInfo[] {
  if (catalogCache && catalogCache.exe === exePath && Date.now() - catalogCache.at < 5 * 60 * 1000) return catalogCache.list;
  try {
    const r = spawnSync(exePath, ["debug", "models"], { encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return catalogCache?.list ?? [];
    const j = JSON.parse(r.stdout);
    const list: ModelInfo[] = (Array.isArray(j?.models) ? j.models : [])
      .filter((m: any) => m && m.visibility === "list" && typeof m.slug === "string")
      .map((m: any) => ({
        slug: m.slug,
        display: String(m.display_name ?? m.slug),
        defaultReasoning: String(m.default_reasoning_level ?? ""),
        efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
          .map((x: any) => String(x?.effort ?? ""))
          .filter(Boolean),
      }));
    catalogCache = { at: Date.now(), exe: exePath, list };
    return list;
  } catch {
    return catalogCache?.list ?? [];
  }
}

/** 通过 App Server 的 thread/list 列出无头（exec）线程。起一次进程，问完就关。 */
function listCodexThreads(exePath: string, limit = 30): Promise<{ ok: boolean; items?: any[]; nextCursor?: string | null; error?: string }> {
  return new Promise((done) => {
    let finished = false;
    let timer: any = null;
    let proc: any;
    const finish = (v: any) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try { proc?.kill(); } catch { /* 已经退了 */ }
      done(v);
    };
    try {
      proc = spawn(exePath, ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e: any) {
      return done({ ok: false, error: String(e?.message ?? e) });
    }
    timer = setTimeout(() => finish({ ok: false, error: "app-server 15 秒没回" }), 15000);
    const send = (o: any) => { try { proc.stdin.write(JSON.stringify(o) + "\n"); } catch { /* 管道关了 */ } };
    let buf = "";
    proc.stdout.on("data", (d: any) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          send({ method: "initialized", params: {} });
          send({ id: 3, method: "thread/list", params: { sourceKinds: ["exec"], sortKey: "updated_at", useStateDbOnly: true, limit } });
        } else if (m.id === 3) {
          if (m.error) return finish({ ok: false, error: String(m.error?.message ?? JSON.stringify(m.error)).slice(0, 300) });
          const data = Array.isArray(m.result?.data) ? m.result.data : [];
          finish({
            ok: true,
            nextCursor: m.result?.nextCursor ?? null,
            items: data.map((x: any) => ({
              id: String(x.id ?? ""),
              preview: String(x.preview ?? x.name ?? "").slice(0, 160),
              updatedAt: Number(x.updatedAt ?? 0) || null,
              model: x.model ?? null,
              reasoningEffort: x.reasoningEffort ?? null,
              cwd: x.cwd ?? null,
              status: x.status ?? null,
            })),
          });
        }
      }
    });
    proc.on("error", (e: any) => finish({ ok: false, error: String(e?.message ?? e) }));
    proc.on("exit", () => { if (!finished) finish({ ok: false, error: "app-server 提前退出" }); });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "whalelife_codex", version: "1.0.0" } } });
  });
}


type Config = {
  /** codex.exe 路径。留空自动找。 */
  codex_exe: string;
  /** 默认沙箱。read-only 只能读，workspace-write 能写。 */
  default_sandbox: Sandbox;
  /** 默认工作目录。留空用 data/work。 */
  default_cwd: string;
  /** 额外允许写的目录（分号分隔的绝对路径）。只在 workspace-write 下生效，cwd 之外再加这几棵。 */
  writable_roots: string;
  /** 连一个已开启监听的 app-server。现在 GUI 不开端口，留空即可。 */
  server_url: string;
  /** 单次最长跑多少分钟；超过这个数状态里标「超时」（不自动杀，用 codex_stop 停）。 */
  max_minutes: number;
  /** 保留最近多少次运行记录，更旧的清掉。 */
  keep_runs: number;
  /** 默认模型，留空用 Codex 自己的配置。 */
  model: string;
  /** 默认思考程度（model_reasoning_effort）。留空用 Codex 自己的配置。 */
  reasoning_effort: string;
  /** 只读网关通行令牌（两边填同一个）。保存时写到 skill 目录的 token.txt。 */
  gateway_token: string;
  /** skill 目录（whalelife-readonly），令牌和 ctl.mjs 都在它下面。 */
  gateway_skill_dir: string;
  /** 网关转发的宿主端口。 */
  gateway_upstream_port: number;
  /** 运行结束后通知 selfcare 的 receipt 分页。 */
  notify_wake: boolean;
  /** 给 Codex 子进程注入的代理，例如 http://127.0.0.1:10808。留空不注入。 */
  proxy: string;
};

const DEFAULTS: Config = {
  codex_exe: "",
  default_sandbox: "read-only",
  default_cwd: "",
  writable_roots: "",
  server_url: "",
  max_minutes: 20,
  keep_runs: 24,
  model: "",
  reasoning_effort: "",
  gateway_token: "",
  gateway_skill_dir: join(homedir(), ".agents", "skills", "whalelife-readonly"),
  gateway_upstream_port: 9270,
  notify_wake: true,
  proxy: "",
};

/** 代理地址校验：能解析、scheme 在允许清单里、主机名非空。http:// / http://:1 这类残缺值一律当没填。 */
const PROXY_SCHEMES = new Set(["http:", "https:", "socks4:", "socks5:", "socks5h:"]);
function normalizeProxy(raw: any): string {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s || /\s/.test(s)) return "";
  let u: URL;
  try { u = new URL(s); } catch { return ""; }
  if (!PROXY_SCHEMES.has(u.protocol)) return "";
  if (!u.hostname) return "";
  return s;
}

/** 额外可写目录：分号或换行分隔的绝对路径；相对路径丢掉、重复去重。 */
function parseRoots(raw: any): string[] {
  const list: any[] = Array.isArray(raw) ? raw : String(raw ?? "").split(/[;\n]/);
  const out: string[] = [];
  for (const item of list) {
    const t = String(item ?? "").trim().replace(/^"+|"+$/g, "");
    if (!t) continue;
    if (!/^[A-Za-z]:[\\/]/.test(t) && !t.startsWith("/")) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}
function normalizeWritableRoots(raw: any): string { return parseRoots(raw).join(";"); }
/** TOML 字符串字面量：没单引号就用字面量串，否则退回基本串并转义反斜杠。 */
function tomlStr(s: string): string {
  if (!s.includes("'")) return "'" + s + "'";
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function normalize(raw: any): Config {
  return {
    codex_exe: typeof raw?.codex_exe === "string" ? raw.codex_exe.trim() : "",
    default_sandbox: raw?.default_sandbox === "workspace-write" ? "workspace-write" : "read-only",
    default_cwd: typeof raw?.default_cwd === "string" ? raw.default_cwd.trim() : "",
    writable_roots: normalizeWritableRoots(raw?.writable_roots),
    server_url: typeof raw?.server_url === "string" ? raw.server_url.trim() : "",
    max_minutes: Number(raw?.max_minutes) > 0 ? Math.min(600, Math.floor(Number(raw.max_minutes))) : DEFAULTS.max_minutes,
    keep_runs: Number(raw?.keep_runs) > 0 ? Math.min(500, Math.floor(Number(raw.keep_runs))) : DEFAULTS.keep_runs,
    model: typeof raw?.model === "string" ? raw.model.trim() : "",
    reasoning_effort: REASONING_LEVELS.includes(String(raw?.reasoning_effort ?? "").trim()) ? String(raw.reasoning_effort).trim() : "",
    gateway_token: typeof raw?.gateway_token === "string" && /^[A-Za-z0-9_-]{32,}$/.test(raw.gateway_token.trim()) ? raw.gateway_token.trim() : "",
    gateway_skill_dir: typeof raw?.gateway_skill_dir === "string" && raw.gateway_skill_dir.trim() ? raw.gateway_skill_dir.trim() : DEFAULTS.gateway_skill_dir,
    gateway_upstream_port: Number(raw?.gateway_upstream_port) >= 1 && Number(raw?.gateway_upstream_port) <= 65535 ? Math.floor(Number(raw.gateway_upstream_port)) : DEFAULTS.gateway_upstream_port,
    notify_wake: typeof raw?.notify_wake === "boolean" ? raw.notify_wake : DEFAULTS.notify_wake,
    proxy: normalizeProxy(raw?.proxy),
  };
}

/** 给 Codex 子进程准备环境变量：NO_COLOR，加可选的代理。只影响这个子进程，不动系统设置。 */
function buildEnv(c: Config): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  if (c.proxy) {
    env.HTTP_PROXY = c.proxy;
    env.HTTPS_PROXY = c.proxy;
    env.ALL_PROXY = c.proxy;
    env.http_proxy = c.proxy;
    env.https_proxy = c.proxy;
    env.all_proxy = c.proxy;
    // 本机地址直连。保留调用方原有的 NO_PROXY（大小写两套都认），只追加、不覆盖。
    const keep = [...new Set((env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((x) => x.trim()).filter(Boolean))];
    for (const h of ["127.0.0.1", "localhost", "::1"]) if (!keep.includes(h)) keep.push(h);
    env.NO_PROXY = keep.join(",");
    env.no_proxy = env.NO_PROXY;
  }
  return env;
}

/** 把令牌和上游端口写到 skill 目录，ctl.mjs 从那儿读。 */
async function syncGateway(c: Config) {
  const dir = join(resolve(c.gateway_skill_dir), "scripts");
  await mkdir(dir, { recursive: true });
  if (c.gateway_token) await writeFile(join(dir, "token.txt"), c.gateway_token + "\n", { mode: 0o600 });
  await writeFile(join(dir, "gateway.json"), JSON.stringify({ upstreamPort: c.gateway_upstream_port, tokenSource: "token.txt" }, null, 2) + "\n", "utf8");
}

type Run = {
  id: string;
  prompt: string;
  sandbox: Sandbox;
  cwd: string;
  started: number;
  ended?: number;
  exit?: number | null;
  thread_id?: string;
  pid?: number;
  killed?: boolean;
  stderr_tail?: string;
  reconciled?: boolean;
};

const alive = new Map<string, { proc: any; meta: Run }>();
/** 派活台账（和 dsh / marvis / antigravity / workbuddy / opencode 共用一份实现）：id 就是 run_id。 */
const ledger = makeJobs(join(DATA, "jobs"));

function nowId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 查找 codex 可执行文件：Windows 支持 AppX 包（版本号会变），全平台看 PATH / 常见安装位置。 */
function findExe(cfg: Config): { path: string; from: string } | null {
  if (cfg.codex_exe && existsSync(cfg.codex_exe)) return { path: cfg.codex_exe, from: "config" };
  if (IS_WINDOWS) {
    try {
      const ps = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
        { encoding: "utf8", timeout: 20000, windowsHide: true },
      );
      const loc = String(ps.stdout ?? "").trim().split(/\r?\n/).pop()?.trim() ?? "";
      if (loc) {
        const exe = join(loc, "app", "resources", "codex.exe");
        if (existsSync(exe)) return { path: exe, from: "appx" };
      }
    } catch {
      /* 没有 PowerShell/AppX 时继续找 PATH */
    }
  }
  const onPath = findExecutable(["codex"]);
  if (onPath) return { path: onPath, from: "path" };
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    join(homedir(), ".local", "bin", IS_WINDOWS ? "codex.exe" : "codex"),
    join(homedir(), ".npm-global", "bin", IS_WINDOWS ? "codex.cmd" : "codex"),
    IS_WINDOWS && localAppData ? join(localAppData, "Programs", "OpenAI", "Codex", "codex.exe") : "",
    IS_MAC ? "/opt/homebrew/bin/codex" : "",
    "/usr/local/bin/codex",
    "/usr/bin/codex",
    IS_MAC ? join(homedir(), "Applications", "Codex.app", "Contents", "MacOS", "codex") : "",
    IS_MAC ? "/Applications/Codex.app/Contents/MacOS/codex" : "",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate) && (IS_WINDOWS || executableFile(candidate))) return { path: candidate, from: "common" };
  }
  return null;
}

async function readMeta(dir: string): Promise<Run | null> {
  try {
    return JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  } catch {
    return null;
  }
}

async function writeMeta(dir: string, meta: Run) {
  await writeFile(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
}

async function listRuns(): Promise<Run[]> {
  try {
    const names = await readdir(RUNS);
    const out: Run[] = [];
    for (const n of names) {
      const m = await readMeta(join(RUNS, n));
      if (m) out.push(m);
    }
    return out.sort((a, b) => b.started - a.started);
  } catch {
    return [];
  }
}

async function tailFile(path: string, lines: number): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    const arr = text.split(/\r?\n/).filter((s) => s.trim().length > 0);
    return arr.slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** 从 --json 事件流里挑出可读的句子，别把整段 JSON 丢给人看。 */
function readableEvents(jsonl: string, limit: number): string[] {
  const out: string[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    let e: any;
    try {
      e = JSON.parse(s);
    } catch {
      continue;
    }
    const t = e?.type ?? "";
    if (t === "thread.started") out.push(`线程 ${e.thread_id}`);
    else if (t === "item.completed") {
      const it = e.item ?? {};
      if (it.type === "agent_message" && it.text) out.push(String(it.text).slice(0, 400));
      else if (it.type === "command_execution") out.push(`$ ${String(it.command ?? "").slice(0, 160)} → exit ${it.exit_code ?? "?"}`);
      else if (it.type === "file_change") out.push(`改文件 ${(it.paths ?? []).join(", ")}`.slice(0, 200));
      else if (it.type === "reasoning") out.push(`…${String(it.text ?? "").slice(0, 120)}`);
    } else if (t === "turn.failed" || t === "error") {
      out.push(`失败：${String(e?.error?.message ?? e?.message ?? "").slice(0, 300)}`);
    }
  }
  return out.slice(-limit);
}

async function prune(keep: number) {
  const runs = await listRuns();
  for (const r of runs.slice(keep)) {
    try {
      await rm(join(RUNS, r.id), { recursive: true, force: true });
    } catch {
      /* 删不掉就先留着 */
    }
  }
}

/** 读这条线程的 rollout（~/.codex/sessions）里最后一个 token_count 的 rate_limits，写进 data/quota.json。
 *  只是给总览页看的快照：读不到 / 解析不了就什么都不写，绝不影响运行本身。 */
async function recordQuota(threadId: string) {
  try {
    const home = process.env.CODEX_HOME || join(homedir(), ".codex");
    const root = join(home, "sessions");
    const names = await readdir(root, { recursive: true });
    const hit = (names as string[]).find((n) => String(n).endsWith("-" + threadId + ".jsonl"));
    if (!hit) return;
    const file = join(root, String(hit));
    const size = (await stat(file)).size;
    const take = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(take);
    const fh = await open(file, "r");
    try {
      await fh.read(buf, 0, take, size - take);
    } finally {
      await fh.close();
    }
    let rl: any = null;
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes("rate_limits")) continue;
      try {
        const j = JSON.parse(line);
        const r = j?.payload?.rate_limits ?? j?.rate_limits;
        if (r) rl = r;
      } catch {
        /* 半行（rollout 还在写）就跳过 */
      }
    }
    if (!rl) return;
    const win = (x: any) =>
      x && typeof x === "object"
        ? { usedPercent: Number(x.used_percent), windowMinutes: Number(x.window_minutes), resetsAt: Number(x.resets_at) }
        : null;
    await writeQuota(DATA, {
      at: Date.now(),
      kind: "rate_limits",
      plan: typeof rl.plan_type === "string" ? rl.plan_type : null,
      primary: win(rl.primary),
      secondary: win(rl.secondary),
      credits: rl.credits ? { hasCredits: !!rl.credits.has_credits, unlimited: !!rl.credits.unlimited, balance: rl.credits.balance ?? null } : null,
    });
  } catch {
    /* 展示件，失败就算 */
  }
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
  await mkdir(RUNS, { recursive: true });

  /** 上一任 worker 睡着 / 重载前没来得及收尾的运行：醒来时从磁盘补齐（写 ended、读 thread_id、记额度）。
   *  只读文件、只看 pid 在不在 —— 不发任何停止信号（认不出归属的 pid 绝不碰，同 #90）。 */
  const finishRun = async (meta: Run) => {
    const dir = join(RUNS, meta.id);
    try {
      const events = await readFile(join(dir, "events.jsonl"), "utf8");
      const m = events.match(/"thread_id":"([0-9a-f-]{36})"/);
      if (m && !meta.thread_id) meta.thread_id = m[1];
    } catch { /* 没有就没有 */ }
    if (!meta.stderr_tail) meta.stderr_tail = (await tailFile(join(dir, "stderr.log"), 5)).slice(0, 400);
    meta.ended = Date.now();
    meta.reconciled = true;
    meta.exit = null;
    try { await writeMeta(dir, meta); } catch { /* 写不上也不能抛 */ }
    if (meta.thread_id) void recordQuota(meta.thread_id);
    ctx.logger.info(`无头 Codex：${meta.id} 醒来后补记收尾（pid ${meta.pid ?? "?"} 已不在）`);
    try { await prune(cfg.keep_runs); } catch { /* 裁剪失败不影响 */ }
  };
  /** 还活着的运行：这任 worker 没有它的 proc 句柄，盯着 pid，等它自己退了再补收尾。
   *  盯梢用的 setInterval 会让 idleCheck 判 busy —— 就是「等它结束才睡」。 */
  /** pid 被别人复用了：创建时间和这次运行的开工时间对不上。 */
  const reusedPid = (meta: Run, info: { created: number }) =>
    !!(info.created && meta.started && Math.abs(info.created - meta.started) > 120000);
  /** 还活着的运行：这任 worker 没有它的 proc 句柄，盯着 pid，等它自己退了再补收尾。
   *  盯梢用的 setInterval 会让 idleCheck 判 busy —— 就是「等它结束才睡」。 */
  const watching = new Set<string>();
  const watchRun = (meta: Run) => {
    if (watching.has(meta.id)) return;
    watching.add(meta.id);
    let ticks = 0;
    const stopWatch = () => { clearInterval(timer); watching.delete(meta.id); };
    const timer = setInterval(() => {
      ticks += 1;
      if (meta.pid && isAlive(meta.pid)) {
        // 每 2 秒只看 pid 在不在；每 30 秒核一次身份（Windows 上 procInfo 要起一次 PowerShell，别每 tick 都查）。
        // pid 被别的进程复用了 —— 原进程早没了，照旧收尾；不然这个定时器永远挂着，插件再也睡不了。
        if (ticks % 15 !== 0) return;
        const info = procInfo(meta.pid);
        if (!info.known) return;
        if (info.alive && !reusedPid(meta, info)) return;
        stopWatch();
        void finishRun(meta).catch(() => { /* 下一次巡检还会碰到 */ });
        return;
      }
      stopWatch();
      void finishRun(meta).catch(() => { /* 下一次巡检还会碰到 */ });
    }, 2000);
    ctx.signal.addEventListener("abort", () => stopWatch(), { once: true });
  };
  let reconciling = false;
  let reconcileRetry = 0;
  const reconcile = async () => {
    if (reconciling) return;
    reconciling = true;
    let unknown = 0;
    try {
      let names: string[] = [];
      try { names = await readdir(RUNS); } catch { return; }
      for (const n of names) {
        try {
          if (alive.has(n)) continue;
          const meta = await readMeta(join(RUNS, n));
          if (!meta || meta.ended || meta.killed) continue;
          if (meta.pid) {
            const info = procInfo(meta.pid);
            if (!info.known) { unknown += 1; continue; }   // 查不上：不动，过 30 秒再查一次
            if (info.alive && !reusedPid(meta, info)) { watchRun(meta); continue; }
            // pid 不在、或创建时间对不上（复用的 pid）→ 补记收尾
          }
          await finishRun(meta).catch(() => { /* 单条失败不连累别的 */ });
        } catch { /* 单条失败不连累别的 */ }
      }
    } finally {
      reconciling = false;
    }
    // procInfo 没查成（多半是 PowerShell 忙/超时）：30 秒后再查，最多 5 次；unref 的定时器不挡休眠
    if (unknown > 0 && reconcileRetry < 5) {
      reconcileRetry += 1;
      setTimeout(() => void reconcile(), 30000).unref();
    } else if (unknown === 0) {
      reconcileRetry = 0;
    }
  };
  void reconcile();

  /** 起一次。立刻返回，不等它跑完 —— 一次生成几十秒到几分钟，等就是超时。 */
  const start = async (opts: {
    prompt: string;
    sandbox?: Sandbox;
    approval?: Approval;
    cwd?: string;
    resume?: string;
    model?: string;
    reasoning?: string;
    origin?: string;
  }): Promise<{ ok: boolean; error?: string; run?: Run }> => {
    await reload();
    const found = findExe(cfg);
    if (!found) return { ok: false, error: "没找到 codex 可执行文件：装没装 Codex/Codex CLI？也可以在设置里手填路径" };

    const id = nowId();
    const dir = join(RUNS, id);
    await mkdir(dir, { recursive: true });

    const work = opts.cwd?.trim() || cfg.default_cwd || join(DATA, "work");
    await mkdir(work, { recursive: true });
    const outFile = join(dir, "events.jsonl");
    const lastFile = join(dir, "last.txt");
    const errFile = join(dir, "stderr.log");

    const sandbox = opts.sandbox ?? cfg.default_sandbox;
    const approval: Approval = opts.approval ?? "never";
    const args = ["exec", "-s", sandbox, "-c", `approval_policy="${approval}"`, "--skip-git-repo-check", "--json", "-o", lastFile];
    if (cfg.server_url) args.push("--remote", cfg.server_url);
    const model = opts.model?.trim() || cfg.model;
    if (model) args.push("-m", model);
    const reasoning = opts.reasoning?.trim() || cfg.reasoning_effort;
    if (reasoning) args.push("-c", `model_reasoning_effort="${reasoning}"`);
    // 不存在的目录直接跳过（写错的路径交给 Codex 可能起不来）；只把真有的交给沙箱
    const extraRoots = parseRoots(cfg.writable_roots).filter((r) => { try { return existsSync(r); } catch { return false; } });
    if (sandbox === "workspace-write" && extraRoots.length) {
      args.push("-c", `sandbox_workspace_write.writable_roots=[${extraRoots.map(tomlStr).join(", ")}]`);
    }
    if (opts.resume) args.push("resume", opts.resume);
    args.push(opts.prompt);

    const meta: Run = { id, prompt: opts.prompt.slice(0, 300), sandbox, cwd: work, started: Date.now() };
    await writeMeta(dir, meta);
    // 派出即记账：插件 reload、掉通知都不丢，醒来一看就知道这条还没收尾。
    await ledger.begin(id, opts.prompt, { sandbox, cwd: work, timeout_seconds: Math.round(Number(cfg.max_minutes || 30) * 60) });

    // 输出落到文件，不留在内存里 —— 一次跑下来事件流几百 KB。
    const so = createWriteStream(outFile, { flags: "a" });
    const se = createWriteStream(errFile, { flags: "a" });
    so.on("error", () => { /* 写事件流失败不连累宿主 */ });
    se.on("error", () => { /* 同上 */ });

    // close 和 error 都可能先到：只收尾一次；spawn 失败（'error' 事件）也要落到 meta，
    // 否则 unhandled 'error' 会把宿主整个带崩。
    let finalized = false;
    let pidSaved: Promise<void> | undefined;
    const finalize = async (code: number | null, spawnError?: any) => {
      if (finalized) return;
      finalized = true;
      try { so.end(); } catch { /* 已关 */ }
      try { se.end(); } catch { /* 已关 */ }
      meta.ended = Date.now();
      meta.exit = code;
      if (spawnError) meta.stderr_tail = String(spawnError?.message ?? spawnError).slice(0, 400);
      try {
        const events = await readFile(outFile, "utf8");
        const m = events.match(/"thread_id":"([0-9a-f-]{36})"/);
        if (m) meta.thread_id = m[1];
      } catch {
        /* 没有就没有 */
      }
      if (!meta.stderr_tail) meta.stderr_tail = (await tailFile(errFile, 5)).slice(0, 400);
      await pidSaved; // 极快退出时也要让结束记录最后落盘。
      try { await writeMeta(dir, meta); } catch { /* 写不上也不能抛 */ }
      if (meta.thread_id) void recordQuota(meta.thread_id);
      alive.delete(id);
      await ledger.finish(id, { ok: code === 0 && !spawnError && !meta.killed }, { stderr: meta.stderr_tail || undefined });
      ctx.logger.info(`无头 Codex：${id} ${spawnError ? "起不来" : "结束"} exit=${code}`);
      if (cfg.notify_wake && !meta.killed) {
        const source = code === 0 && !spawnError ? "codex" : "codex-fail";
        void wakeNotify({ source, id, port: cfg.gateway_upstream_port }).then((result) => {
          if (!result.ok) ctx.logger.warn(`无头 Codex：${id} ${source} ${result.error}`);
        });
      }
      try { await prune(cfg.keep_runs); } catch { /* 裁剪失败不影响 */ }
    };

    let proc;
    try {
      proc = spawn(found.path, args, {
        cwd: work,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: true,
        env: buildEnv(cfg),
      });
    } catch (error: any) {
      await finalize(null, error);
      return { ok: false, error: `起不来：${error?.message ?? String(error)}` };
    }
    // 第一次 await 前就监听，避免漏掉启动失败的 error 或快速退出的 close。
    proc.on("close", (code: number | null) => { void finalize(code); });
    proc.on("error", (error: any) => { void finalize(null, error); });
    proc.stdout.on("data", (c: any) => so.write(c));
    proc.stderr.on("data", (c: any) => se.write(c));

    meta.pid = proc.pid;
    alive.set(id, { proc, meta });
    pidSaved = writeMeta(dir, meta).catch(() => ctx.logger.warn(`无头 Codex：${id} 写入 pid 失败`));
    ctx.logger.info(`无头 Codex：${id} 起 pid=${proc.pid} sandbox=${sandbox} cwd=${work}`);
    await pidSaved;
    // 不 unref：子进程的 ProcessWrap 留着，休眠巡检的 idleCheck 就会判 busy ——
    // 跑的中途不会被睡掉（睡会杀掉 worker，close 没人听，收尾就丢了）。子进程是 detached 的，
    // worker 停了它也不跟着没。
    return { ok: true, run: meta };
  };

  const describe = async (meta: Run): Promise<any> => {
    const dir = join(RUNS, meta.id);
    const events = await tailFile(join(dir, "events.jsonl"), 4000);
    const last = (await tailFile(join(dir, "last.txt"), 1)).slice(0, 2000);
    const living = alive.has(meta.id);
    // 插件 reload 后内存里的进程表丢了：meta 没 ended、但 pid 还活着，就是还在跑，别报成「失败 exit=undefined」。
    let pidAlive = false;
    if (!living && !meta.ended && meta.killed !== true && meta.pid) {
      try { process.kill(meta.pid, 0); pidAlive = true; } catch { pidAlive = false; }
    }
    const minutes = meta.ended ? (meta.ended - meta.started) / 60000 : (Date.now() - meta.started) / 60000;
    const over = !meta.ended && minutes > cfg.max_minutes;
    return {
      id: meta.id,
      state: living || pidAlive
        ? (over ? "超时（可用 codex_stop 停）" : "在跑")
        : meta.killed ? "已停"
        : meta.ended ? (meta.reconciled ? "已结束（醒来后补记）" : meta.exit === 0 ? "完成" : `失败 exit=${meta.exit}`)
        : "已中断（进程没了）",
      thread_id: meta.thread_id ?? (() => {
        const m = events.match(/"thread_id":"([0-9a-f-]{36})"/);
        return m ? m[1] : null;
      })(),
      sandbox: meta.sandbox,
      cwd: meta.cwd,
      minutes: Number(minutes.toFixed(1)),
      prompt: meta.prompt,
      answer: last || null,
      tail: readableEvents(events, 8),
      stderr: living ? undefined : meta.stderr_tail || undefined,
    };
  };

  ctx.tools.register({
    name: "codex_status",
    description: "看无头 Codex 的状态：可执行文件找没找到、有哪些任务在跑、最近几次的结果。不带参数就列全部。",
    schema: {
      type: "object",
      properties: { run_id: { type: "string", description: "某一次运行的 id，省略则列最近的" } },
      required: [],
    },
    danger: "safe",
    run: async (args: any) => {
      await reload();
      const found = findExe(cfg);
      if (args?.run_id) {
        const meta = await readMeta(join(RUNS, String(args.run_id)));
        if (!meta) return JSON.stringify({ ok: false, error: `没有这次运行：${args.run_id}` });
        return JSON.stringify({ ok: true, codex: found ? { path: found.path, from: found.from } : null, run: await describe(meta) });
      }
      const runs = await listRuns();
      const items = await Promise.all(runs.slice(0, 8).map((r) => describe(r)));
      return JSON.stringify({
        ok: true,
        codex: found ? { path: found.path, from: found.from } : null,
        max_minutes: cfg.max_minutes,
        running: alive.size,
        in_flight: await ledger.inFlight(),
        recent: items,
      });
    },
  });

  ctx.tools.register({
    name: "codex_run",
    description: "在后台让 Codex 干一件活，立刻返回、不等跑完。有窗口没窗口都行，不模拟键鼠。带上 resume 可接一条已有线程（uuid）。跑完用 codex_status 看结果。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要它做什么" },
        sandbox: { type: "string", description: "read-only（只能读，默认）或 workspace-write（能改文件）" },
        approval: { type: "string", description: "审批策略：never（默认，非交互必须）/ on-request / on-failure / untrusted" },
        cwd: { type: "string", description: "工作目录，省略用插件默认的 data/work" },
        resume: { type: "string", description: "接一条已有线程的 uuid" },
        model: { type: "string", description: "指定模型，省略用 Codex 自己的配置" },
        reasoning: { type: "string", description: "思考程度：minimal / low / medium / high / xhigh / max / ultra / persistent，省略用配置或 Codex 默认" },
      },
      required: ["prompt"],
    },
    danger: "ask",
    run: async (args: any) => {
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) return JSON.stringify({ ok: false, error: "prompt 不能为空" });
      const sandbox: Sandbox = args?.sandbox === "workspace-write" ? "workspace-write" : undefined as any;
      const ap = String(args?.approval ?? "").trim();
      const approval: Approval | undefined =
        ap === "never" || ap === "on-request" || ap === "on-failure" || ap === "untrusted" ? ap : undefined;
      const r = await start({
        prompt,
        sandbox,
        approval,
        cwd: typeof args?.cwd === "string" ? args.cwd : undefined,
        resume: typeof args?.resume === "string" ? args.resume.trim() : undefined,
        model: typeof args?.model === "string" ? args.model : undefined,
        reasoning: typeof args?.reasoning === "string" ? args.reasoning : undefined,
      });
      if (!r.ok) return JSON.stringify({ ok: false, error: r.error });
      return JSON.stringify({
        ok: true,
        run_id: r.run!.id,
        job_id: r.run!.id,
        pid: r.run!.pid,
        sandbox: r.run!.sandbox,
        cwd: r.run!.cwd,
        note: "已经起在后台了，过几十秒用 codex_status 看结果。" + (cfg.notify_wake ? "收尾时会尝试唤醒 receipt 分页。" : ""),
      });
    },
  });

  ctx.tools.register({
    name: "codex_tail",
    description: "读某一次无头 Codex 运行的事件流尾部（命令、改的文件、最后的回答）。",
    schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "运行 id，省略则取最近一次" },
        lines: { type: "integer", description: "要看几条，默认 20" },
      },
      required: [],
    },
    danger: "safe",
    run: async (args: any) => {
      const runs = await listRuns();
      const id = args?.run_id ? String(args.run_id) : runs[0]?.id;
      if (!id) return JSON.stringify({ ok: false, error: "还没有任何一次运行" });
      const dir = join(RUNS, id);
      if (!existsSync(dir)) return JSON.stringify({ ok: false, error: `没有这次运行：${id}` });
      const n = Number(args?.lines) > 0 ? Math.min(200, Math.floor(Number(args.lines))) : 20;
      const events = await tailFile(join(dir, "events.jsonl"), 4000);
      const last = await tailFile(join(dir, "last.txt"), 1);
      return JSON.stringify({
        ok: true,
        run_id: id,
        answer: last ? last.slice(0, 2000) : null,
        events: readableEvents(events, n),
      });
    },
  });

  /**
   * 读 Codex 自己的线程记录。GUI 和 codex exec 写的是同一份 sqlite，
   * 所以 GUI 列表里按来源过滤掉的 exec 线程，这里照样读得到。
   */
  const historyFile = (): string | null => {
    const dir = join(homedir(), ".codex");
    try {
      const names = readdirSync(dir).filter((n) => /^thread_history(_\d+)?\.sqlite$/.test(n));
      if (!names.length) return null;
      const pick = names
        .map((n) => ({ n, k: Number((n.match(/_(\d+)\.sqlite$/) || [])[1] ?? 0) }))
        .sort((a, b) => b.k - a.k)[0];
      return join(dir, pick.n);
    } catch {
      return null;
    }
  };

  const openHistory = async (): Promise<{ db?: any; file?: string; error?: string }> => {
    const file = historyFile();
    if (!file) return { error: "没找到 ~/.codex/thread_history*.sqlite —— 这台机器上 Codex 还没跑过线程？" };
    try {
      const { DatabaseSync } = await import("node:sqlite");
      return { db: new DatabaseSync(file, { readOnly: true }), file };
    } catch (error: any) {
      return { error: `打不开线程库：${error?.message ?? String(error)}` };
    }
  };

  /** 一条 item 的正文：agentMessage 是顶层 text，userMessage 在 content[] 里。 */
  const itemText = (json: string): string => {
    try {
      const it = JSON.parse(json);
      if (typeof it?.text === "string") return it.text;
      if (Array.isArray(it?.content)) {
        return it.content
          .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
          .filter((x: string) => x)
          .join("\n");
      }
      return "";
    } catch {
      return "";
    }
  };
  const stamp = (ms?: number | null): string | null => {
    if (!ms) return null;
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return null;
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  const threadTitle = (db: any, threadId: string): string | null => {
    try {
      const row = db
        .prepare(
          "select item_json from thread_items where thread_id = ? and item_type = 'userMessage' order by rollout_ordinal asc limit 1",
        )
        .get(threadId);
      if (!row) return null;
      const t = itemText(row.item_json).replace(/\s+/g, " ").trim();
      return t ? t.slice(0, 80) : null;
    } catch {
      return null;
    }
  };

  const listThreads = async (limit: number) => {
    const o = await openHistory();
    if (o.error) return { ok: false, error: o.error };
    const db = o.db;
    try {
      const rows = db
        .prepare(
          "select thread_id, count(*) n, max(created_at_ms) last from thread_items group by thread_id order by last desc limit ?",
        )
        .all(limit);
      const items = rows.map((r: any) => ({
        thread_id: r.thread_id,
        title: threadTitle(db, r.thread_id),
        items: Number(r.n),
        last: stamp(Number(r.last)),
      }));
      return { ok: true, db: o.file, count: items.length, threads: items };
    } catch (error: any) {
      return { ok: false, error: `查库失败：${error?.message ?? String(error)}` };
    } finally {
      try { db.close(); } catch {}
    }
  };

  const readThread = async (threadId: string, turns: number, perTurn: number, all: boolean) => {
    const o = await openHistory();
    if (o.error) return { ok: false, error: o.error };
    const db = o.db;
    try {
      const ts = db
        .prepare(
          "select turn_id, status, started_at, completed_at, duration_ms from thread_turns where thread_id = ? order by rollout_ordinal desc limit ?",
        )
        .all(threadId, turns);
      if (!ts.length) return { ok: false, error: `没有这条线程，或者它还没有轮次：${threadId}` };
      const q = db.prepare(
        "select item_type, created_at_ms, item_json from thread_items where thread_id = ? and turn_id = ? and item_type in ('userMessage','agentMessage') order by rollout_ordinal asc",
      );
      const rounds: any[] = [];
      for (const t of ts.reverse()) {
        const rows = q.all(threadId, t.turn_id);
        const users: string[] = [];
        const agents: string[] = [];
        for (const r of rows) {
          const text = itemText(r.item_json);
          if (!text.trim()) continue;
          if (r.item_type === "userMessage") users.push(text);
          else agents.push(text);
        }
        const clip = (x: string) => x.slice(0, 1200);
        rounds.push({
          turn: t.turn_id.slice(0, 8),
          status: t.status,
          at: stamp(Number(t.started_at) * 1000),
          seconds: t.duration_ms ? Math.round(Number(t.duration_ms) / 1000) : null,
          ask: all ? users.map(clip) : users.slice(0, 1).map(clip),
          reply: all ? agents.map(clip) : agents.slice(-Math.min(perTurn, agents.length)).map(clip),
        });
      }
      const total = db.prepare("select count(*) c from thread_turns where thread_id = ?").get(threadId);
      return {
        ok: true,
        thread_id: threadId,
        title: threadTitle(db, threadId),
        turns_total: Number(total?.c ?? 0),
        rounds,
      };
    } catch (error: any) {
      return { ok: false, error: `读线程失败：${error?.message ?? String(error)}` };
    } finally {
      try { db.close(); } catch {}
    }
  };

  ctx.tools.register({
    name: "codex_read",
    description:
      "读 Codex 的线程记录（GUI 里跑的和无头跑的都在同一份库）。不带 thread_id 就列最近的线程；带上就读那条线程最近几轮的问答，不用去翻 GUI。",
    schema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "线程 uuid；省略则列出最近的线程" },
        turns: { type: "integer", description: "读最近几轮，默认 3" },
        per_turn: { type: "integer", description: "每轮最多几条回答，默认 1" },
        all: { type: "boolean", description: "true 表示该轮所有问答都给，默认只给首条问和末条答" },
        limit: { type: "integer", description: "列线程时列几条，默认 10" },
      },
      required: [],
    },
    danger: "safe",
    run: async (args: any) => {
      const id = typeof args?.thread_id === "string" ? args.thread_id.trim() : "";
      if (!id) {
        const n = Number(args?.limit) > 0 ? Math.min(50, Math.floor(Number(args.limit))) : 10;
        return JSON.stringify(await listThreads(n));
      }
      const turns = Number(args?.turns) > 0 ? Math.min(20, Math.floor(Number(args.turns))) : 3;
      const perTurn = Number(args?.per_turn) > 0 ? Math.min(20, Math.floor(Number(args.per_turn))) : 1;
      return JSON.stringify(await readThread(id, turns, perTurn, args?.all === true));
    },
  });
  ctx.tools.register({
    name: "codex_stop",
    description: "停掉一次正在跑的无头 Codex。",
    schema: { type: "object", properties: { run_id: { type: "string", description: "运行 id，省略则停最近一次在跑的" } }, required: [] },
    danger: "ask",
    run: async (args: any) => {
      let id = args?.run_id ? String(args.run_id) : undefined;
      if (!id) {
        const running = [...alive.keys()];
        if (!running.length) return JSON.stringify({ ok: false, error: "现在没有在跑的" });
        id = running[0];
      }
      const rec = alive.get(id);
      if (!rec) {
        const meta = await readMeta(join(RUNS, id));
        if (!meta) return JSON.stringify({ ok: false, error: `没有这次运行：${id}` });
        // 已经收尾的运行绝不再碰 pid —— 旧 PID 可能已被系统分给别的进程。
        if (meta.ended || meta.killed) {
          return JSON.stringify({ ok: false, run_id: id, error: "这次已经结束了，不会再发停止信号" });
        }
        if (!meta.pid) return JSON.stringify({ ok: false, error: "这次没有记录 pid，已经结束了" });
        // 插件重载后内存里已经没有这次运行的进程。此时磁盘上留着的 pid 可能已被系统分给别的程序，
        // 光凭创建时间 / 命令行推断都是猜 —— 认不出来就不发停止信号，只说清，让人自己决定。
        const info = procInfo(meta.pid);
        const hint = !info.known
          ? "查不到这个 pid 的进程身份"
          : !info.alive
            ? "这个 pid 现在已经不存在了（那次运行应该已经结束）"
            : "这个 pid 现在有别的进程在跑（可能是那次、也可能已被复用）";
        return JSON.stringify({
          ok: false,
          run_id: id,
          pid: meta.pid,
          needs_manual: true,
          error: `没发停止信号：插件重载过，认不出 pid ${meta.pid} 还是不是那次运行的进程（${hint}）。若确定要结束它，请手动执行 ${manualKillHint(meta.pid)}`,
        });
      }
      if (!rec.proc || rec.proc.exitCode !== null || rec.proc.signalCode !== null) {
        return JSON.stringify({ ok: false, run_id: id, error: "这次已经结束了，不会再发停止信号" });
      }
      try {
        const pid = rec.proc?.pid ?? rec.meta.pid;
        const killed = pid ? killTree(pid, { force: true }) : false;
        if (!killed) rec.proc.kill("SIGTERM");
      } catch {
        /* 已经退了 */
      }
      rec.meta.killed = true;
      await writeMeta(join(RUNS, id), rec.meta);
      return JSON.stringify({ ok: true, run_id: id, note: "已发停止信号" });
    },
  });

  ctx.tools.register({
    name: "codex_ack",
    description:
      "把 Codex 派活台账里已经验收的活标掉：给 id（就是 run_id）标那一条，不给就把所有跑完待验收的都标掉。标完 codex_status 的 in_flight 里就不再出现它们。",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "要标的 run_id（codex_run 返回的那个），省略则把所有 finished 的都标掉" },
      },
    },
    danger: "safe",
    run: async (args: any) => {
      const id = typeof args?.id === "string" && args.id.trim() ? args.id.trim() : "";
      const done = await ledger.ack(id || undefined);
      return JSON.stringify({ ok: true, acked: done, count: done.length });
    },
  });

  ctx.web.api("/plugins/agents/codex/jobs", async (_req: any, res: any) => {
    const now = Date.now();
    const jobs = await ledger.list();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, in_flight: await ledger.inFlight(now), items: jobs.slice(0, 12).map((j) => ledger.view(j, now)) }));
  });

  ctx.web.api("/plugins/agents/codex/jobs/ack", async (req: any, res: any) => {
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

  ctx.web.api("/plugins/agents/codex/save", async (req: any, res: any) => {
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
      await syncGateway(merged);
      return reply(200, { ok: true, ...merged });
    } catch (error: any) {
      return reply(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/codex/gateway", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const action = String((raw.trim() ? JSON.parse(raw) : {}).action ?? "status");
      if (!["start", "stop", "status"].includes(action)) return reply(400, { ok: false, error: "action 只能是 start / stop / status" });
      const script = join(cfg.gateway_skill_dir, "scripts", "ctl.mjs");
      if (!existsSync(script)) return reply(400, { ok: false, error: "没找到 ctl.mjs：" + script });
      const r = spawnSync(process.execPath, [script, action], {
        encoding: "utf8",
        timeout: 30000,
        windowsHide: true,
        env: { ...process.env, WHALE_UPSTREAM_PORT: String(cfg.gateway_upstream_port) },
      });
      const text = String(r.stdout ?? "").trim();
      const line = text.split(/\r?\n/).filter(Boolean).pop() ?? "";
      let parsed: any = null;
      try { parsed = JSON.parse(line); } catch { parsed = null; }
      if (!parsed) return reply(502, { ok: false, error: (String(r.stderr ?? "") || text || "ctl 没有输出").slice(0, 400) });
      return reply(200, { ok: true, status: parsed.status ?? 0, note: parsed.already ? "本来就在跑" : action === "stop" ? "已停" : "", raw: parsed });
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/codex/runs", async (_req: any, res: any) => {
    const runs = await listRuns();
    const items = await Promise.all(runs.slice(0, 12).map((r) => describe(r)));
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, running: alive.size, items }));
  });

  ctx.web.api("/plugins/agents/codex/threads", async (_req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      await reload();
      const found = findExe(cfg);
      if (!found) return reply(400, { ok: false, error: "没找到 codex 可执行文件" });
      const r = await listCodexThreads(found.path, 30);
      if (r.ok && Array.isArray(r.items)) {
        const runs = await Promise.all((await listRuns()).slice(0, 60).map((x) => describe(x)));
        const byThread = new Map<string, any>();
        for (const run of runs) if (run.thread_id) byThread.set(String(run.thread_id), run);
        for (const t of r.items) {
          const run = byThread.get(String(t.id));
          if (!run) continue;
          t.runId = run.id;
          t.state = run.state;
          t.minutes = run.minutes;
          t.answer = run.answer ?? null;
        }
      }
      return reply(200, r);
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/agents/codex/run", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.trim() ? JSON.parse(raw) : {};
      const prompt = String(body?.prompt ?? "").trim();
      if (!prompt) return reply(400, { ok: false, error: "prompt 不能为空" });
      const r = await start({
        prompt,
        resume: typeof body?.resume === "string" && body.resume.trim() ? body.resume.trim() : undefined,
        sandbox: body?.sandbox === "workspace-write" ? "workspace-write" : undefined,
        cwd: typeof body?.cwd === "string" ? body.cwd : undefined,
      });
      if (!r.ok) return reply(400, { ok: false, error: r.error });
      return reply(200, { ok: true, run_id: r.run!.id, job_id: r.run!.id, pid: r.run!.pid });
    } catch (error: any) {
      return reply(500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.page(
    "/plugins/agents/codex/",
    async (_req: any, res: any) => {
      await reload();
      const found = findExe(cfg);
      const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      const catalog = found ? readModelCatalog(found.path) : [];
      const catJson = JSON.stringify(catalog).replace(/</g, "\\u003c");
      let readme = "";
      try {
        readme = await readFile(join(HERE, "README.md"), "utf8");
      } catch {
        readme = "（sub/codex/README.md 缺失）";
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>无头 Codex</title><link rel="stylesheet" href="/ui/styles.css">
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
  <fieldset><legend>怎么用</legend>
    <p class="hint">这条插件让 Codex 在后台干活：不弹窗口、不抢焦点、不模拟键盘。跑出来的线程在 Codex 应用里也能打开，接着聊。</p>
    <p class="hint">可执行文件：${found ? `<code>${esc(found.path)}</code>（${found.from === "appx" ? "自动找到" : "手填的"}）` : `<b style="color:#c00">没找到</b>，去「设置」页填路径`}</p>
  </fieldset>
  <fieldset><legend>在跑 / 未验收</legend>
    <div id="cdjobs" class="hint">读取中…</div>
    <button id="cdackall" type="button">全部标已验收</button>
    <p class="hint">一条活从派出到验收之间都挂在这儿：<code>running</code> 是派出还没结果（插件 reload 过、通知丢了也会留在这一档），<code>finished</code> 是跑完等你验。超时没回来那条会标出来。id 就是 run_id。</p>
  </fieldset>
  <fieldset id="runsBox" hidden><legend>没有生成线程的运行</legend>
    <div id="runs" class="hint"></div>
  </fieldset>
  <fieldset><legend>续聊一个已有线程</legend>
    <label for="resumeid">线程 id（uuid）</label>
    <input id="resumeid" type="text" placeholder="留空 = 新开一条线程">
    <label for="resumeprompt">接着说…</label>
    <textarea id="resumeprompt" rows="2" placeholder="要对这条线程说什么"></textarea>
    <div class="row"><div><button id="resumego" type="button">派它续聊</button></div><span id="resumemsg" class="hint"></span></div>
    <p class="hint">走 <code>codex exec resume &lt;id&gt;</code>，后台跑、不等它跑完；跑完在下面「Codex 线程」里看。</p>
  </fieldset>
  <fieldset><legend>Codex 线程（exec）</legend>
    <div class="row"><div><button id="threload" type="button">刷新</button></div><span id="thmsg" class="hint"></span></div>
    <div id="thlist" class="hint">读取中…</div>
    <p class="hint">来自 App Server 的 <code>thread/list</code>（sourceKinds: exec）。点「续聊」会把线程 id 填到上面的框里。</p>
  </fieldset>
</section>
<section class="pg" id="pg-setup" hidden>
  <fieldset><legend>可执行文件</legend>
    <label for="exe">codex 可执行文件路径</label>
    <input id="exe" type="text" value="${esc(cfg.codex_exe)}" placeholder="留空自动查找（Windows: AppX / PATH；Linux/macOS: PATH 或常见目录）">
    <p class="hint">Windows 上留空会先按已安装的 AppX 包查找（升级换版本号也能跟上），找不到再查 PATH/常见目录；Linux/macOS 查 PATH 和常见目录，也可以直接手填。</p>
  </fieldset>
  <fieldset><legend>默认值</legend>
    <div class="row">
      <div><label for="sandbox">默认沙箱</label>
        <select id="sandbox"><option value="read-only" ${cfg.default_sandbox === "read-only" ? "selected" : ""}>read-only（只能读）</option>
        <option value="workspace-write" ${cfg.default_sandbox === "workspace-write" ? "selected" : ""}>workspace-write（能改文件）</option></select>
      </div>
      <div><label for="maxmin">单次最长（分钟）</label><input id="maxmin" type="number" min="1" max="600" value="${cfg.max_minutes}"></div>
    </div>
    <label for="cwd">默认工作目录</label>
    <input id="cwd" type="text" value="${esc(cfg.default_cwd)}" placeholder="留空用 data/work">
    <p class="hint">别指到有 AGENTS.md 的仓库根上——Codex 会往上找到它，把整份内容当指令读进去。</p>
    <label for="wroots">额外可写目录（分号分隔）</label>
    <input id="wroots" type="text" value="${esc(cfg.writable_roots)}" placeholder="例如 K:\WhaleLife\whalelife\work；留空 = 只写工作目录">
    <p class="hint">只在 workspace-write 下生效。cwd 保持不变（仍是上面那个，不会引来 AGENTS.md），另外把这几棵目录交给沙箱当可写根。</p>
    <label for="model">默认模型</label>
    ${catalog.length
      ? `<select id="model"><option value="">跟随 Codex 自己的配置（config.toml）</option>${catalog.map((m) => `<option value="${esc(m.slug)}" ${cfg.model === m.slug ? "selected" : ""}>${esc(m.display)}（${esc(m.slug)}）</option>`).join("")}${cfg.model && !catalog.some((m) => m.slug === cfg.model) ? `<option value="${esc(cfg.model)}" selected>${esc(cfg.model)}（不在目录里，原样传）</option>` : ""}</select>`
      : `<input id="model" type="text" value="${esc(cfg.model)}" placeholder="留空用 Codex 自己的配置（没拿到模型目录，手填）">`}
    <label for="reasoning">思考程度（reasoning effort）</label>
    <select id="reasoning">
      <option value="" ${cfg.reasoning_effort === "" ? "selected" : ""}>跟随 Codex 自己的配置（config.toml）</option>
      ${REASONING_LEVELS.map((l) => `<option value="${l}" ${cfg.reasoning_effort === l ? "selected" : ""}>${l}</option>`).join("")}
    </select>
    <p class="hint">传法 <code>-c model_reasoning_effort=…</code>。选项按上面选的模型过滤（来自 <code>codex debug models</code>）；留空则用它 config.toml 里的设置。换模型后档位会被清空重选。</p>
    <p class="hint">Codex 的模型池和宿主不是一套：宿主模型（如 deepseek-flash）会被它拒。常用：gpt-6.3-astra（默认）、gpt-6.1-sol、gpt-6.2-astra、gpt-6-sol…</p>
    <label for="proxy">代理</label>
    <input id="proxy" type="text" value="${esc(cfg.proxy)}" placeholder="例如 http://127.0.0.1:10808，留空不注入">
    <p class="hint">只注入给 Codex 这个子进程，不动系统代理。填了会给它设 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY，本机地址走直连。</p>
  </fieldset>
  <fieldset><legend>连已有 app-server</legend>
    <label for="server">server 地址</label>
    <input id="server" type="text" value="${esc(cfg.server_url)}" placeholder="留空 = 自己起进程">
    <p class="hint">Codex 应用启动的 app-server 没开 --listen，所以现在填了也连不上。真要连，得先自己起一个带 <code>--listen ws://…</code> 的。不管连不连，线程都在同一个 ~/.codex/sessions 里，两边都看得到。</p>
  </fieldset>
  <fieldset><legend>只读网关（给别的 agent 用）</legend>
    <p class="hint">只开四条只读接口：状态、日志、会话列表、单个会话的上下文。固定在 127.0.0.1:9273，不对外网。</p>
    <label for="gtoken">通行令牌（两边填同一个）</label>
    <div class="row">
      <div><input id="gtoken" type="text" value="${esc(cfg.gateway_token)}" placeholder="至少 32 位，字母数字-_"></div>
      <div><button id="ggen" type="button">生成一个</button></div>
    </div>
    <p class="hint">保存时会写到 skill 目录的 <code>token.txt</code>：${esc(cfg.gateway_skill_dir)}。Codex 那边读同一个文件，所以这里改一次，两边就一致。</p>
    <div class="row">
      <div><label for="gport">上游端口</label><input id="gport" type="number" min="1" max="65535" value="${cfg.gateway_upstream_port}"></div>
      <div><label>网关</label><button id="gstart" type="button">启动</button> <button id="gstop" type="button">停止</button></div>
    </div>
    <p class="hint" id="gstat">网关状态：读取中…</p>
  </fieldset>
  <fieldset><legend>收尾唤醒</legend>
    <label><input id="notify_wake" type="checkbox" ${cfg.notify_wake ? "checked" : ""}> 任务成功或失败时唤醒 receipt 分页</label>
    <p class="hint">使用上方的宿主上游端口，手动停止时不发。若 Codex 自己的 notify 也调用唤醒脚本，成功时会重复发送。</p>
  </fieldset>
  <fieldset><legend>记录</legend>
    <label for="keep">保留最近几次</label><input id="keep" type="number" min="1" max="500" value="${cfg.keep_runs}">
  </fieldset>
  <button id="save">保存</button>
</section>
<section class="pg" id="pg-doc" hidden>
  <fieldset><legend>接入说明（喂给 Codex 用）</legend>
    <p class="hint">这一段是给 Codex 自己看的对齐说明：这边怎么调它、实测到哪些行为、想请它确认什么。复制下面整段，贴到 Codex 的对话框里。</p>
    <div class="row"><div><button id="docCopy" type="button">复制全文</button></div><span id="docMsg" class="hint"></span></div>
    <div id="docview" class="md-view"></div>
    <details class="md-raw"><summary>看原文（Markdown）</summary><pre id="readmetext" style="white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6;max-height:520px;overflow:auto;border:1px solid rgba(127,127,127,.25);border-radius:6px;padding:10px;margin-top:8px">${esc(readme)}</pre></details>
  </fieldset>
</section>
</div>
</div>
<script>
const $=(id)=>document.getElementById(id);
const CATALOG=${catJson};
function fillReasoning(){
  const sel=$("reasoning"); if(!sel) return;
  const cur=sel.value;
  const selM=$("model");
  const m=(selM&&selM.tagName==="SELECT")?CATALOG.find(x=>x.slug===selM.value):null;
  const levels=m?m.efforts:(CATALOG.length?Array.from(new Set(CATALOG.reduce((a,x)=>a.concat(x.efforts),[]))):["minimal","low","medium","high","xhigh","max","ultra","persistent"]);
  let html='<option value="">跟随 Codex 自己的配置（config.toml）</option>';
  html+=levels.map(l=>'<option value="'+l+'">'+l+(m&&m.defaultReasoning===l?'（模型默认）':'')+'</option>').join("");
  if(cur&&levels.indexOf(cur)<0) html+='<option value="'+cur+'">'+cur+'（当前值，该模型可能不支持）</option>';
  sel.innerHTML=html;
  if(cur) sel.value=cur;
}

const msg=(t,c)=>{const el=$("msg");el.textContent=t;el.style.color=c||"#0a6";setTimeout(()=>{if(el.textContent===t)el.textContent=""},3000);};
document.querySelectorAll(".tab").forEach(b=>b.onclick=()=>{
  document.querySelectorAll(".tab").forEach(x=>x.classList.toggle("active",x===b));
  document.querySelectorAll(".pg").forEach(s=>s.hidden=(s.id!=="pg-"+b.dataset.pg));
});
$("save").onclick=async()=>{
  const body={codex_exe:$("exe").value,default_sandbox:$("sandbox").value,default_cwd:$("cwd").value,
    notify_wake:$("notify_wake").checked,
    server_url:$("server").value,max_minutes:Number($("maxmin").value),keep_runs:Number($("keep").value),model:$("model").value,reasoning_effort:$("reasoning").value,
    gateway_token:$("gtoken").value,gateway_upstream_port:Number($("gport").value),proxy:$("proxy").value,writable_roots:$("wroots").value};
  $("save").disabled=true;
  try{
    const r=await fetch("/plugins/agents/codex/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    j.ok?msg("已保存"):msg("保存失败："+(j.error||"未知"),"#c00");
  }catch(e){msg("保存失败："+e,"#c00");}
  finally{$("save").disabled=false;}
};
async function gw(action){
  const el=$("gstat");el.textContent="网关状态：处理中…";
  try{
    const r=await fetch("/plugins/agents/codex/gateway",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action})});
    const j=await r.json();
    el.textContent=j.ok?("网关状态："+(j.status===200?"在听":"未通")+(j.note?" · "+j.note:"")):("网关状态：失败 · "+(j.error||"未知"));
  }catch(e){el.textContent="网关状态：失败 · "+e;}
}
$("gstart").onclick=()=>gw("start");
$("gstop").onclick=()=>gw("stop");
$("ggen").onclick=()=>{const a=new Uint8Array(32);crypto.getRandomValues(a);$("gtoken").value=Array.from(a,x=>("0"+x.toString(16)).slice(-2)).join("");};
fetch("/plugins/agents/codex/gateway",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"status"})}).then(r=>r.json()).then(j=>{const el=$("gstat");if(el)el.textContent=j.ok?("网关状态："+(j.status===200?"在听":"未通")):("网关状态：失败 · "+(j.error||"未知"));}).catch(()=>{});
async function loadRuns(){
  try{
    const r=await fetch("/plugins/agents/codex/runs",{method:"POST"});
    const j=await r.json();
    const box=$("runs"),wrap=$("runsBox");
    if(!j.ok){wrap.hidden=true;return;}
    const items=(j.items||[]).filter(x=>!x.thread_id);
    if(!items.length){wrap.hidden=true;return;}
    wrap.hidden=false;
    box.innerHTML=items.map(x=>
      '<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+x.id+'</b> · '+x.state+
      ' · '+x.minutes+' 分钟'+
      '<div style="color:#666;margin-top:4px">'+String(x.prompt||"").replace(/</g,"&lt;").slice(0,120)+'</div>'+
      (x.answer?'<div style="margin-top:4px">'+String(x.answer).replace(/</g,"&lt;").slice(0,300)+'</div>':'')+
      '</div>').join("");
  }catch(e){$("runs").textContent="读取失败："+e;}
}
async function codexJobs(){
  const box=$("cdjobs");if(!box)return;
  const e=(t)=>String(t==null?"":t).replace(/&/g,"&amp;").replace(/</g,"&lt;");
  try{
    const r=await fetch("/plugins/agents/codex/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    const j=await r.json();
    const list=(j.ok&&j.in_flight)||[];
    if(!list.length){box.textContent="没有在跑的、也没有待验收的。";return;}
    box.innerHTML=list.map(function(x){
      const tag=x.state==="running"?(x.stale?"在跑（超时没回来，去 runs 里核对）":"在跑"):"待验收";
      return '<div style="border-bottom:1px solid #eee;padding:8px 0"><b>'+e(x.id)+'</b> · '+e(tag)+' · '+x.seconds+' 秒'
        +(x.ok===true?" · 成功":x.ok===false?" · 失败":"")
        +(x.error?'<div style="color:#c00">'+e(String(x.error).slice(0,200))+'</div>':"")
        +'<div style="color:#666;margin-top:4px">'+e(String(x.prompt||"").slice(0,100))+'</div>'
        +(x.state==="finished"?' <button type="button" class="cdack" data-id="'+e(x.id)+'">标已验收</button>':"")
        +'</div>';
    }).join("");
    box.querySelectorAll(".cdack").forEach(function(b){
      b.onclick=async function(){
        b.disabled=true;
        try{ await fetch("/plugins/agents/codex/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:b.dataset.id})}); }catch(err){}
        codexJobs();
      };
    });
  }catch(err){box.textContent="读不到："+err;}
}
if($("cdackall"))$("cdackall").onclick=async()=>{
  try{ await fetch("/plugins/agents/codex/jobs/ack",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); }catch(err){}
  codexJobs();
};
loadRuns();
codexJobs();
fillReasoning();
if($("model")&&$("model").tagName==="SELECT"){$("model").onchange=()=>{$("reasoning").value="";fillReasoning();};}
async function loadThreads(){
  const box=$("thlist");box.textContent="读取中…";
  try{
    const r=await fetch("/plugins/agents/codex/threads",{method:"POST"});
    const j=await r.json();
    if(!j.ok){box.textContent="读取失败："+(j.error||"未知");return;}
    if(!j.items||!j.items.length){box.textContent="还没有 exec 线程。";return;}
    box.innerHTML=j.items.map(x=>{
      const t=x.updatedAt?new Date(x.updatedAt*1000).toLocaleString():"";
      const st=x.state?(' · <span style="color:'+(/失败|超时/.test(x.state)?'#c00':'#0a6')+'">'+x.state+'</span>'):'';
      return '<div style="border-bottom:1px solid #eee;padding:6px 0">'+
        '<div>'+String(x.preview||"(无预览)").replace(/</g,"&lt;").slice(0,130)+'</div>'+
        '<div style="color:#666;font-size:12px">'+t+(x.model?' · '+x.model:'')+(x.reasoningEffort?' · '+x.reasoningEffort:'')+st+' · '+String(x.id).slice(0,8)+
        ' <button type="button" data-tid="'+x.id+'" onclick="useThread(this.dataset.tid)">续聊</button></div>'+
        (x.answer?'<div style="color:#444;font-size:12px;margin-top:3px">'+String(x.answer).replace(/</g,"&lt;").slice(0,160)+'</div>':'')+
        '</div>';
    }).join("");
  }catch(e){box.textContent="读取失败："+e;}
}
function useThread(id){$("resumeid").value=id;$("resumeprompt").focus();$("resumemsg").textContent="已填线程 "+String(id).slice(0,8);}
$("threload").onclick=loadThreads;
$("resumego").onclick=async()=>{
  const p=$("resumeprompt").value.trim();
  if(!p){$("resumemsg").textContent="先写点要说的";return;}
  $("resumego").disabled=true;
  try{
    const body={prompt:p}; const rid=$("resumeid").value.trim(); if(rid) body.resume=rid;
    const r=await fetch("/plugins/agents/codex/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const j=await r.json();
    $("resumemsg").textContent=j.ok?("已派 "+j.run_id+"，后台跑"):("失败："+(j.error||"未知"));
    if(j.ok){$("resumeprompt").value="";setTimeout(()=>{if(typeof loadRuns==="function")loadRuns();if(typeof codexJobs==="function")codexJobs();if(typeof loadThreads==="function")loadThreads();},1500);}
  }catch(e){$("resumemsg").textContent="失败："+e;}
  finally{$("resumego").disabled=false;}
};
loadThreads();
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
  try{ await navigator.clipboard.writeText(t); $("docMsg").textContent="已复制，贴给 Codex 吧"; }
  catch(e){ const r=document.createRange(); r.selectNodeContents($("readmetext")); const sl=getSelection(); sl.removeAllRanges(); sl.addRange(r); $("docMsg").textContent="已选中，按 Ctrl+C"; }
  setTimeout(()=>{$("docMsg").textContent="";},2500);
};
</script></body></html>`);
    },
    { title: "无头 Codex", settings: true, navigation: true },
  );
}
