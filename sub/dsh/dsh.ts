/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! WhaleLife「无头 DSH」—— DeepSeek Harness 的 headless CLI 封装
 *
 * 入口是 DSH 自带的 `headless` profile：
 *   D:\DSH\DeepSeek Harness.exe  --expose-internals <cli.js> --profile headless [--json] …
 * 任务文本走 stdin（不走 argv，空格、换行、以 - 开头都安全）。
 *
 * 几条实测写死的：
 * - PATH 里的 `dsh` 是坏的（旧 ollama-shim 指向不存在的 D:\Deepseek），只用绝对路径。
 * - spawn .cmd 在 Windows 上要 shell，所以直接 spawn exe + ELECTRON_RUN_AS_NODE=1。
 * - 成功判据：JSON 模式看「退出码 0 且 final.reason.kind === 'completed'」；
 *   文本模式看退出码 0。stderr 是诊断，不是协议。
 * - 本机 headless profile 已经恢复了账号登录三行并把默认模型切到 deepseek-account；
 *   要改模型/推理强度，用 --patch 覆盖 agent-default-model 那一行。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type DshPermission = "read-only" | "workspace-write" | "danger-full-access";
export type DshConfig = {
  /** DeepSeek Harness.exe 路径。默认装到 D:\DSH。 */
  dsh_exe: string;
  /** cli.js 路径。留空按 exe 同目录推：resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js */
  cli_js: string;
  /** 默认工作目录。留空用 data/work。 */
  default_cwd: string;
  /** 权限预设（--permission-mode）。 */
  permission_mode: DshPermission;
  /** 单次最长等多少秒，超时杀进程。 */
  timeout_seconds: number;
  /** 模型（deepseek-flash 等）。留空=用 profile 里那份。 */
  model: string;
  /** 思考程度。DeepSeek 两条路由只认 off / low / high / max（medium 会报 UNSUPPORTED_REASONING_EFFORT）。留空=同上。 */
  reasoning: string;
  /** 配合 model/reasoning 生成 --patch 用的 provider 路由。 */
  provider: string;
};

export const DSH_DEFAULTS: DshConfig = {
  dsh_exe: process.platform === "win32" ? "D:\\DSH\\DeepSeek Harness.exe" : "",
  cli_js: "",
  default_cwd: "",
  permission_mode: "workspace-write",
  timeout_seconds: 600,
  model: "",
  reasoning: "",
  provider: "deepseek-account",
};

const PERMS: DshPermission[] = ["read-only", "workspace-write", "danger-full-access"];

export function normalizeDsh(raw: any): DshConfig {
  return {
    dsh_exe: typeof raw?.dsh_exe === "string" && raw.dsh_exe.trim() ? raw.dsh_exe.trim() : DSH_DEFAULTS.dsh_exe,
    cli_js: typeof raw?.cli_js === "string" ? raw.cli_js.trim() : "",
    default_cwd: typeof raw?.default_cwd === "string" ? raw.default_cwd.trim() : "",
    permission_mode: PERMS.includes(raw?.permission_mode) ? raw.permission_mode : DSH_DEFAULTS.permission_mode,
    timeout_seconds:
      Number(raw?.timeout_seconds) > 0 ? Math.min(3600, Math.floor(Number(raw.timeout_seconds))) : DSH_DEFAULTS.timeout_seconds,
    model: typeof raw?.model === "string" ? raw.model.trim() : "",
    reasoning: typeof raw?.reasoning === "string" ? raw.reasoning.trim() : "",
    provider: typeof raw?.provider === "string" && raw.provider.trim() ? raw.provider.trim() : DSH_DEFAULTS.provider,
  };
}

/** exe 与 cli.js 的实际路径。cli_js 留空就从 exe 目录推出来。 */
export function dshPaths(cfg: DshConfig): { exe: string; cli: string } {
  const exe = cfg.dsh_exe || DSH_DEFAULTS.dsh_exe;
  const cli =
    cfg.cli_js ||
    join(dirname(exe), "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  return { exe, cli };
}

export function dshStatus(cfg: DshConfig): any {
  const { exe, cli } = dshPaths(cfg);
  const exe_ok = existsSync(exe);
  // app.asar 里的路径 existsSync 看不到（Electron 才认得），按 exe 在不在判。
  const cli_ok = existsSync(cli) || /app\.asar[\\/]/i.test(cli);
  let version = "";
  if (exe_ok && cli_ok) {
    try {
      const r = spawnSync(exe, ["--expose-internals", cli, "-V"], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        timeout: 15000,
        windowsHide: true,
        encoding: "utf8",
      });
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
      const m = out.match(/\d+\.\d+\.\d+[-\w.]*/);
      version = m ? m[0] : out.split(/\r?\n/).filter((l) => l.trim())[0]?.slice(0, 60) ?? "";
    } catch {
      version = "";
    }
  }
  return {
    ok: exe_ok && cli_ok,
    exe,
    cli,
    exe_exists: exe_ok,
    cli_exists: cli_ok,
    version,
    permission_mode: cfg.permission_mode,
    model: cfg.model || null,
    reasoning: cfg.reasoning || null,
    provider: cfg.provider,
  };
}

/** model / reasoning / provider 写成一份 --patch 文件（agent-default-model 那一行）。都没填就不写。 */
export async function writeDshPatch(cfg: DshConfig, dir: string): Promise<string> {
  if (!cfg.model && !cfg.reasoning) return "";
  await mkdir(dir, { recursive: true });
  const file = join(dir, "model-patch.yml");
  const yml = [
    "- id: agent-default-model",
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    "  config:",
    `    provider: ${cfg.provider || "deepseek-account"}`,
    `    model: ${cfg.model || "deepseek-flash"}`,
    `    reasoningEffort: ${cfg.reasoning || "low"}`,
    "",
  ].join("\n");
  await writeFile(file, yml, "utf8");
  return file;
}

export type DshResult = {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  seconds: number;
  text: string;
  sessionId?: string;
  reason?: any;
  error?: string;
  events?: number;
};

export function dshRun(
  cfg: DshConfig,
  opts: {
    task: string;
    cwd: string;
    sessionId?: string;
    permissionMode?: DshPermission;
    timeoutSeconds?: number;
    patchFile?: string;
  },
): Promise<DshResult> {
  const { exe, cli } = dshPaths(cfg);
  const t0 = Date.now();
  const timeout = Math.max(5, opts.timeoutSeconds ?? cfg.timeout_seconds);
  const args = ["--expose-internals", cli, "--profile", "headless"];
  if (opts.patchFile) args.push("--patch", opts.patchFile);
  args.push("--json");
  if (opts.sessionId) args.push("--session-id", opts.sessionId);
  args.push("--permission-mode", opts.permissionMode ?? cfg.permission_mode);
  args.push("--approval-policy", "never");

  return new Promise((resolve) => {
    const child = spawn(exe, args, {
      cwd: opts.cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // 非 Windows 给子进程单独开一组，超时时能按组把 Electron 下面的孩子一起收。
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdin.on("error", () => { /* 子进程先退：EPIPE，结果看 close */ });
    child.stdin.end(opts.task, "utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      timedOut = true;
      // Electron 主进程下面还挂着子进程：只 kill 外壳会留孤儿，Windows 上连树一起收。
      try {
        if (process.platform === "win32" && child.pid) {
          const r = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
          if (r.status !== 0) child.kill();
        } else if (child.pid) {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            child.kill();
          }
        } else child.kill();
      } catch { try { child.kill(); } catch { /* 已退出 */ } }
    }, timeout * 1000);

    const finish = (code: number | null, spawnError?: any) => {
      clearTimeout(timer);
      const seconds = Math.round((Date.now() - t0) / 100) / 10;
      const events: any[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        try { events.push(JSON.parse(s)); } catch { /* 坏行跳过 */ }
      }
      const session = events.find((e) => e.type === "session");
      const final = [...events].reverse().find((e) => e.type === "final");
      const errEvent = events.find((e) => e.type === "error");
      const sessionId: string | undefined = final?.sessionId ?? session?.sessionId;
      const reason = final?.reason ?? null;
      const ok = !spawnError && code === 0 && reason?.kind === "completed";
      let error = "";
      if (spawnError) error = String(spawnError?.message ?? spawnError);
      else if (timedOut) error = `等满 ${timeout} 秒还没回来，已杀进程`;
      else if (!ok) {
        if (errEvent) error = String(errEvent.message ?? errEvent.error ?? JSON.stringify(errEvent).slice(0, 200));
        else if (reason && typeof reason === "object") error = `结束时 reason=${JSON.stringify(reason).slice(0, 200)}`;
        else error = (stderr.trim().split(/\r?\n/).filter((l) => l.trim()).pop() ?? `退出码 ${code}`).slice(0, 300);
      }
      resolve({
        ok,
        code: code ?? null,
        timedOut,
        seconds,
        text: typeof final?.text === "string" ? final.text : "",
        sessionId,
        reason,
        error: ok ? undefined : error,
        events: events.length,
      });
    };

    child.on("error", (e: any) => finish(null, e));
    child.on("close", (code: number | null) => finish(code));
  });
}
