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
import { existsSync, readdirSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { IS_MAC, IS_WINDOWS, executableFile, findExecutable } from "../../shared/platform.ts";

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
  /** 手填的 WorkBuddy token（明文，可带 Bearer 前缀）。留空就读 token_file。 */
  auth_token: string;
  /** WorkBuddy 那边写的 token 文件。留空用 ~/.workbuddy/whalelife-token.json。 */
  token_file: string;
  /** 会话的 cwd（ACP session/new 用）。留空用宿主进程的当前目录。 */
  cwd: string;
  /** 局域网/远程 ACP 网关地址，如 http://192.168.1.11:8765；留空用本机 127.0.0.1:port。 */
  acp_url: string;
  /** ACP 网关密码（对应 ~/.codebuddy/settings.json 的 gateway.password）；留空时读本机 settings.json。 */
  gateway_password: string;
};

export const WORKBUDDY_DEFAULTS: WorkBuddyConfig = {
  home: IS_WINDOWS ? "D:\\WorkBuddy" : "",
  node_exe: "",
  cli_js: "",
  port: 8765,
  version_seen: "",
  auth_token: "",
  token_file: "",
  cwd: "",
  acp_url: "",
  gateway_password: "",
};

export function normalizeWorkBuddy(raw: any): WorkBuddyConfig {
  const acpUrl = typeof raw?.acp_url === "string" ? raw.acp_url.trim().replace(/\/+$/, "") : "";
  return {
    home: typeof raw?.home === "string" && raw.home.trim() ? raw.home.trim() : WORKBUDDY_DEFAULTS.home,
    node_exe: typeof raw?.node_exe === "string" ? raw.node_exe.trim() : "",
    cli_js: typeof raw?.cli_js === "string" ? raw.cli_js.trim() : "",
    port: Number(raw?.port) >= 1024 && Number(raw?.port) <= 65535 ? Math.floor(Number(raw.port)) : WORKBUDDY_DEFAULTS.port,
    version_seen: typeof raw?.version_seen === "string" ? raw.version_seen.trim() : "",
    auth_token: typeof raw?.auth_token === "string" ? raw.auth_token.trim() : "",
    token_file: typeof raw?.token_file === "string" ? raw.token_file.trim() : "",
    cwd: typeof raw?.cwd === "string" ? raw.cwd.trim() : "",
    acp_url: acpUrl ? (/^https?:\/\//i.test(acpUrl) ? acpUrl : "http://" + acpUrl) : "",
    gateway_password: typeof raw?.gateway_password === "string" ? raw.gateway_password.trim() : "",
  };
}

const stripBearer = (s: string) => s.replace(/^\s*Bearer\s+/i, "").trim();

/** 约定给 WorkBuddy 写 token 的位置。设置里可改。 */
export function workbuddyTokenPath(cfg: WorkBuddyConfig): string {
  if (cfg.token_file) return cfg.token_file;
  return join(homedir(), ".workbuddy", "whalelife-token.json");
}

/** 读 token：设置里手填的优先，其次读约定文件。只读，不发请求。 */
export function readWorkBuddyToken(cfg: WorkBuddyConfig): {
  token: string;
  source: "" | "config" | "file";
  updated_at?: string;
  error?: string;
} {
  if (cfg.auth_token) return { token: stripBearer(cfg.auth_token), source: "config" };
  const p = workbuddyTokenPath(cfg);
  let raw = "";
  try {
    raw = readFileSync(p, "utf8");
  } catch {
    return { token: "", source: "", error: `没有找到 token 文件：${p}` };
  }
  let text = raw.trim();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1).trim();
  if (!text) return { token: "", source: "", error: "token 文件是空的" };
  try {
    const j = JSON.parse(text);
    const t = stripBearer(String(j?.authToken ?? j?.accessToken ?? j?.access_token ?? j?.token ?? ""));
    if (!t) return { token: "", source: "", error: "token 文件里没有 authToken 字段" };
    return { token: t, source: "file", updated_at: typeof j?.updatedAt === "string" ? j.updatedAt : undefined };
  } catch {
    // 不是 JSON 就当纯文本 token
    const t = stripBearer(text.split(/\r?\n/)[0] ?? "");
    if (!t) return { token: "", source: "", error: "token 文件里读不到东西" };
    let updatedAt: string | undefined;
    try {
      updatedAt = new Date(statSync(p).mtimeMs).toISOString();
    } catch {
      /* 拿不到时间不要紧 */
    }
    return { token: t, source: "file", updated_at: updatedAt };
  }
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

/** 各平台常见的 WorkBuddy/CodeBuddy 安装根目录（配置留空时按顺序找）。 */
function platformWorkBuddyRoots(): string[] {
  if (IS_WINDOWS) {
    return ["D:\\WorkBuddy", "C:\\Program Files\\WorkBuddy"];
  }
  if (IS_MAC) {
    return [
      "/Applications/WorkBuddy.app/Contents",
      join(homedir(), "Applications", "WorkBuddy.app", "Contents"),
      "/Applications/CodeBuddy.app/Contents",
    ];
  }
  return [
    "/opt/WorkBuddy",
    "/opt/CodeBuddy",
    "/usr/share/workbuddy",
    "/usr/lib/workbuddy",
    join(homedir(), ".local", "share", "WorkBuddy"),
  ];
}

/** 扫 node 和 CLI 的实际路径。每次都现扫，升级换版本号也能跟上。 */
export function findToolchain(cfg: WorkBuddyConfig): {
  node: string;
  cli: string;
  version: string;
  node_from: "config" | "scan" | "path" | "host" | "";
  cli_from: "config" | "scan" | "";
} {
  let node = existsSync(cfg.node_exe) ? cfg.node_exe : "";
  let node_from: "config" | "scan" | "path" | "host" | "" = node ? "config" : "";
  if (!node) {
    const root = join(homedir(), ".workbuddy", "binaries", "node", "versions");
    const names = IS_WINDOWS ? ["node.exe"] : [join("bin", "node"), "node"];
    for (const v of versionDirs(root)) {
      let found = "";
      for (const name of names) {
        const p = join(root, v, name);
        if (executableFile(p)) { found = p; break; }
      }
      if (found) {
        node = found;
        node_from = "scan";
        break;
      }
    }
  }
  if (!node) {
    const onPath = findExecutable(["node"]);
    if (onPath) {
      node = onPath;
      node_from = "path";
    } else if (executableFile(process.execPath)) {
      node = process.execPath;
      node_from = "host";
    }
  }

  let cli = existsSync(cfg.cli_js) ? cfg.cli_js : "";
  let cli_from: "config" | "scan" | "" = cli ? "config" : "";
  let version = "";
  const roots = [cfg.home, ...platformWorkBuddyRoots()].filter(Boolean);
  for (const root of roots) {
    for (const v of versionDirs(join(root, "versions"))) {
      const base = join(root, "versions", v, "resources", "app.asar.unpacked", "cli", "bin");
      for (const name of ["codebuddy", "codebuddy.js", "codebuddy.cjs"]) {
        const p = join(base, name);
        if (!existsSync(p)) continue;
        if (!version) version = v;
        if (!cli) {
          cli = p;
          cli_from = "scan";
        }
        break;
      }
      if (cli) break;
    }
    if (cli) break;
  }
  if (!cli && process.platform !== "win32") {
    // Linux 上 WorkBuddy 的目录结构不一样：到 PATH 里找找 codebuddy。
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (!dir) continue;
      const p = join(dir, "codebuddy");
      if (existsSync(p)) {
        cli = p;
        cli_from = "scan";
        break;
      }
    }
  }

  return { node, cli, version, node_from, cli_from };
}

function cliEnv(token?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1", NO_COLOR: "1" };
  // 中国版端点；外面没设过才补，用户自己设了别的以他那份为准
  if (!env.CODEBUDDY_INTERNET_ENVIRONMENT) env.CODEBUDDY_INTERNET_ENVIRONMENT = "internal";
  if (token) env.CODEBUDDY_AUTH_TOKEN = token;
  return env;
}

/** 现状：路径找没找到、版本多少、登录态通不通。只读，不起会话。 */
export async function workbuddyStatus(cfg: WorkBuddyConfig) {
  const t = findToolchain(cfg);
  const tk = readWorkBuddyToken(cfg);
  const tokenInfo = tk.token
    ? { found: true, source: tk.source, updated_at: tk.updated_at ?? null }
    : { found: false, source: "", error: tk.error ?? "" };
  const tokenFile = workbuddyTokenPath(cfg);
  if (!t.node || !t.cli) {
    return {
      ok: true,
      found: false,
      node: t.node,
      cli: t.cli,
      version: t.version,
      error: !t.node ? "没找到 node 可执行文件" : "没找到 CLI 入口 codebuddy",
      token: tokenInfo,
      token_file: tokenFile,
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
      cfg.version_seen && (t.version || ver) && cfg.version_seen !== t.version && cfg.version_seen !== ver
        ? { from: cfg.version_seen, to: t.version || ver }
        : null,
    login_hint: tk.token ? "token 有了，跑一次 probe 看它认不认" : "还没有 token：把「接入说明」喂给 WorkBuddy，或在设置里手填",
    token: tokenInfo,
    token_file: tokenFile,
  };
}

/** 发一句，看它认不认登录。认就回文本，不认回「要登录」。 */
export async function workbuddyProbe(cfg: WorkBuddyConfig, prompt: string) {
  const t = findToolchain(cfg);
  if (!t.node || !t.cli) return { ok: false, error: "没找到 node 或 CLI 入口，去设置里填" };
  const started = Date.now();
  const tk = readWorkBuddyToken(cfg);
  const r = spawnSync(t.node, [t.cli, "-p", prompt, "--output-format", "text"], {
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
    env: cliEnv(tk.token || undefined),
  });
  const out = String(r.stdout ?? "").trim();
  const err = String(r.stderr ?? "").trim();
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const authFail = /Authentication required|\/login/i.test(out + " " + err);
  if (authFail)
    return {
      ok: false,
      need_login: true,
      error: tk.token
        ? "token 没被认（可能过期了）：让 WorkBuddy 重写一遍 token 文件，或重新手填"
        : "还没有 token：把「接入说明」喂给 WorkBuddy，或在设置里手填",
      seconds,
      token_source: tk.source || "",
    };
  if (r.status !== 0 && !out) return { ok: false, error: (err || out || `退出码 ${r.status}`).slice(0, 400), seconds };
  return {
    ok: true,
    text: out.split(/\r?\n/).filter(Boolean).slice(-6).join("\n") || "（它没说话）",
    seconds,
    version: t.version,
  };
}

/** 生成一个登录脚本（Windows .bat / POSIX .sh），起一个真终端窗口跑 TUI。 */
export function workbuddyLoginScript(cfg: WorkBuddyConfig, dataDir: string) {
  const t = findToolchain(cfg);
  if (!t.node || !t.cli) throw new Error(!t.node ? "没找到 node 可执行文件" : "没找到 CLI 入口 codebuddy");
  mkdirSync(dataDir, { recursive: true });
  if (IS_WINDOWS) {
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
  const script = join(dataDir, IS_MAC ? "workbuddy-login.command" : "workbuddy-login.sh");
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const body = [
    "#!/bin/sh",
    "export CODEBUDDY_FORCE_LITE_WB_BUNDLE=1",
    "export NO_COLOR=1",
    'cd "$HOME" || true',
    `exec ${quote(t.node)} ${quote(t.cli)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(script, body, { encoding: "utf8", mode: 0o700 });
  return { bat: script, node: t.node, cli: t.cli };
}

/** 把这个登录脚本用系统终端拉起来，独立进程树，宿主退出也不带走。 */
export function workbuddyOpenLogin(script: string) {
  if (IS_WINDOWS) {
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/c", "start", "", script], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return true;
  }
  const terminals: Array<[string, string[]]> = IS_MAC
    ? [["open", ["-a", "Terminal", script]], ["open", [script]]]
    : [
        ["x-terminal-emulator", ["-e", script]],
        ["gnome-terminal", ["--", script]],
        ["konsole", ["-e", script]],
        ["xfce4-terminal", ["-x", script]],
        ["xterm", ["-e", script]],
      ];
  for (const [cmd, args] of terminals) {
    const found = findExecutable([cmd]);
    if (!found) continue;
    try {
      const child = spawn(found, args, { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    } catch {
      /* 试下一个终端 */
    }
  }
  // 没有图形终端时至少把登录脚本作为后台进程拉起来（没有 TTY 时 TUI 可能直接退出）
  try {
    const child = spawn(script, [], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
