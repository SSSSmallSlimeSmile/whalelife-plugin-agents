/*! WorkBuddy 后端 —— 腾讯 CodeBuddy CLI，挂在「无头 Codex」下面的第三张嘴。
 *
 * 它跟 Marvis 不一样：那边是抠 token 走私有 WebSocket，这边是官方 CLI，
 * 干净得多 —— `-p` 一句一问、`--output-format stream-json` 出流。
 *
 * 代价只有一条：CLI 的登录态跟桌面端不共享，得自己在终端里 /login 走一次 OAuth。
 * 而 OAuth 必须在真终端里点（非 TTY 下 TUI 直接静默退出，抓不到授权链接），
 * 所以「登录」这件事只能做到「把终端窗口拉起来」，不能替人在里面敲字。
 *
 * 已知条件，代码按这个防：
 * 1. 启动必须带 CODEBUDDY_FORCE_LITE_WB_BUNDLE=1，这版只留了 lite 产物。
 * 2. node 和 CLI 都带版本号子目录，升级就换 —— 每次现扫，不写死。
 * 3. 没登录时不报错、也不假装成功，只回「要登录」。
 */
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export type WorkBuddyConfig = {
  /** WorkBuddy 安装根，下面按版本号分子目录。留空用 D:\\WorkBuddy。 */
  home: string;
  /** 手填 node.exe。留空从 ~/.workbuddy/binaries/node/versions 扫最新的。 */
  node_exe: string;
  /** 手填 CLI 入口。留空就按版本号扫 <home>/versions 下最新的那套。 */
  cli_js: string;
  /** 登录页（--serve）用哪个端口。默认 8765。 */
  port: number;
  /** 上次验通的版本号，用来发现它升级了。 */
  version_seen: string;
};

export const WORKBUDDY_DEFAULTS: WorkBuddyConfig = {
  home: "D:\\WorkBuddy",
  node_exe: "",
  cli_js: "",
  port: 8765,
  version_seen: "",
};

export function normalizeWorkBuddy(raw: any): WorkBuddyConfig {
  return {
    home: typeof raw?.home === "string" && raw.home.trim() ? raw.home.trim() : WORKBUDDY_DEFAULTS.home,
    node_exe: typeof raw?.node_exe === "string" ? raw.node_exe.trim() : "",
    cli_js: typeof raw?.cli_js === "string" ? raw.cli_js.trim() : "",
    port: Number(raw?.port) >= 1024 && Number(raw?.port) <= 65535 ? Math.floor(Number(raw.port)) : WORKBUDDY_DEFAULTS.port,
    version_seen: typeof raw?.version_seen === "string" ? raw.version_seen.trim() : "",
  };
}

const cmpVer = (a: string, b: string) => {
  const pa = a.split(/[.\-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.\-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/** 列一个目录下的版本子目录，按版本号从新到旧。 */
function versionDirs(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => /^\d+\.\d+/.test(n) && existsSync(join(dir, n)))
      .sort((a, b) => cmpVer(b, a));
  } catch {
    return [];
  }
}

/** 扫 node 和 CLI 的实际路径。每次都现扫，升级换版本号也能跟上。 */
export function findToolchain(cfg: WorkBuddyConfig): {
  node: string;
  cli: string;
  version: string;
  node_from: "config" | "scan" | "";
  cli_from: "config" | "scan" | "";
} {
  let node = existsSync(cfg.node_exe) ? cfg.node_exe : "";
  let node_from: "config" | "scan" | "" = node ? "config" : "";
  if (!node) {
    const root = join(homedir(), ".workbuddy", "binaries", "node", "versions");
    for (const v of versionDirs(root)) {
      const p = join(root, v, "node.exe");
      if (existsSync(p)) {
        node = p;
        node_from = "scan";
        break;
      }
    }
  }

  let cli = existsSync(cfg.cli_js) ? cfg.cli_js : "";
  let cli_from: "config" | "scan" | "" = cli ? "config" : "";
  let version = "";
  const roots = [cfg.home, "D:\\WorkBuddy", "C:\\Program Files\\WorkBuddy"].filter(Boolean);
  for (const root of roots) {
    for (const v of versionDirs(join(root, "versions"))) {
      const p = join(root, "versions", v, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      if (existsSync(p)) {
        if (!version) version = v;
        if (!cli) {
          cli = p;
          cli_from = "scan";
        }
        break;
      }
    }
    if (cli) break;
  }

  return { node, cli, version, node_from, cli_from };
}

function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1", NO_COLOR: "1" };
}

/** 现状：路径找没找到、版本多少、登录态通不通。只读，不起会话。 */
export async function workbuddyStatus(cfg: WorkBuddyConfig) {
  const t = findToolchain(cfg);
  if (!t.node || !t.cli) {
    return {
      ok: true,
      found: false,
      node: t.node,
      cli: t.cli,
      version: t.version,
      error: !t.node ? "没找到 node.exe" : "没找到 CLI 入口 codebuddy",
    };
  }
  const r = spawnSync(t.node, [t.cli, "--version"], {
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
    env: cliEnv(),
  });
  const out = String(r.stdout ?? "").trim();
  const ver = out.split(/\r?\n/).filter(Boolean).pop() ?? "";
  return {
    ok: true,
    found: true,
    node: t.node,
    node_from: t.node_from,
    cli: t.cli,
    cli_from: t.cli_from,
    version: t.version || ver,
    cli_version: ver,
    version_changed:
      cfg.version_seen && ver && cfg.version_seen !== ver ? { from: cfg.version_seen, to: ver } : null,
    login_hint: "登录状态要跑一次 probe 才知道",
  };
}

/** 发一句，看它认不认登录。认就回文本，不认回「要登录」。 */
export async function workbuddyProbe(cfg: WorkBuddyConfig, prompt: string) {
  const t = findToolchain(cfg);
  if (!t.node || !t.cli) return { ok: false, error: "没找到 node.exe 或 CLI 入口，去设置里填" };
  const started = Date.now();
  const r = spawnSync(t.node, [t.cli, "-p", prompt, "--output-format", "text"], {
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
    env: cliEnv(),
  });
  const out = String(r.stdout ?? "").trim();
  const err = String(r.stderr ?? "").trim();
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const authFail = /Authentication required|\/login/i.test(out + " " + err);
  if (authFail) return { ok: false, need_login: true, error: "还没登录，先在终端里 /login 一次", seconds };
  if (r.status !== 0 && !out) return { ok: false, error: (err || out || `退出码 ${r.status}`).slice(0, 400), seconds };
  return {
    ok: true,
    text: out.split(/\r?\n/).filter(Boolean).slice(-6).join("\n") || "（它没说话）",
    seconds,
    version: t.version,
  };
}

/** 生成一个登录用的 bat，起一个真终端窗口跑 TUI。 */
export function workbuddyLoginScript(cfg: WorkBuddyConfig, dataDir: string) {
  const t = findToolchain(cfg);
  if (!t.node || !t.cli) throw new Error(!t.node ? "没找到 node.exe" : "没找到 CLI 入口 codebuddy");
  mkdirSync(dataDir, { recursive: true });
  const bat = join(dataDir, "workbuddy-login.bat");
  const body = [
    "@echo off",
    "chcp 65001 >nul",
    'set "CODEBUDDY_FORCE_LITE_WB_BUNDLE=1"',
    'set "NO_COLOR=1"',
    `title WorkBuddy CLI 登录`,
    `cd /d "%USERPROFILE%"`,
    `"${t.node}" "${t.cli}" %*`,
    "echo.",
    "echo --- 退出后这个窗口可以关掉 ---",
    "pause",
    "",
  ].join("\r\n");
  writeFileSync(bat, body, "utf8");
  return { bat, node: t.node, cli: t.cli };
}

/** 把这个 bat 用 start 拉起来，独立进程树，宿主退出也不带走。 */
export function workbuddyOpenLogin(bat: string) {
  const child = spawn(process.env.ComSpec || "cmd.exe", ["/c", "start", "", bat], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
  return true;
}
