/*! WorkBuddy 的「登录页」那条路 —— 用 CLI 自带的 --serve。
 *
 * 为什么不用 TUI：从宿主这种没有控制台的进程里 start 出来的终端窗口，
 * codebuddy 的 TUI 一进去就自己退了（进程只剩 cmd 卡在 pause，窗口也不可见）。
 * 实测两回都这样，不是参数没给对。
 *
 * --serve 那条反而干净：它就是一个本地 HTTP 服务，起来时在 stdout 上打
 *
 *   Web UI      http://127.0.0.1:8765/?password=<随机>
 *   Password    <随机>
 *
 * 把这两样抓给页面，点链接进浏览器走登录，凭据落到 ~/.codebuddy，
 * 之后 -p 就能直接派活。宿主不用碰终端。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import type { WorkBuddyConfig } from "./workbuddy.ts";
import { findToolchain } from "./workbuddy.ts";

export type ServeInfo = {
  ok: boolean;
  running: boolean;
  port: number;
  url: string;
  password: string;
  pid: number;
  log: string;
  error?: string;
};

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

export function portUp(port: number, host = "127.0.0.1", timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (v: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

/** 取一个 pid 的命令行。known=false 表示没查成。 */
function procInfo(pid: number): { known: boolean; alive: boolean; cmd: string } {
  if (!pid || pid <= 0) return { known: true, alive: false, cmd: "" };
  for (const sh of ["pwsh", "powershell"]) {
    const ps =
      '$p = Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '"; ' +
      'if ($p) { [pscustomobject]@{ cmd = [string]$p.CommandLine } | ConvertTo-Json -Compress }';
    let r: any;
    try {
      r = spawnSync(sh, ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    } catch {
      continue;
    }
    if (!r || r.error || r.status !== 0) continue;
    const text = String(r.stdout ?? "").trim();
    if (!text) return { known: true, alive: false, cmd: "" };
    try {
      const j = JSON.parse(text.split(/\r?\n/).pop() ?? text);
      return { known: true, alive: true, cmd: String(j.cmd ?? "") };
    } catch {
      continue;
    }
  }
  return { known: false, alive: false, cmd: "" };
}
function readCreds(logPath: string): { url: string; password: string } {
  let text = "";
  try {
    text = stripAnsi(readFileSync(logPath, "utf8"));
  } catch {
    return { url: "", password: "" };
  }
  const url = /Web\s+UI\s+(https?:\/\/\S+)/.exec(text)?.[1] ?? "";
  const password = /Password\s+(\S+)/.exec(text)?.[1] ?? "";
  return { url, password };
}

/** 起（或复用）serve，等端口通、从日志里把 URL 和密码抓回来。 */
export async function workbuddyServeStart(
  cfg: WorkBuddyConfig,
  dataDir: string,
  port = 8765,
): Promise<ServeInfo> {
  const logPath = join(dataDir, "wb-serve.log");
  const pidPath = join(dataDir, "wb-serve.pid");
  mkdirSync(dataDir, { recursive: true });

  const already = await portUp(port);
  if (already) {
    const c = readCreds(logPath);
    let pid = 0;
    try {
      pid = Number(readFileSync(pidPath, "utf8").trim()) || 0;
    } catch {
      pid = 0;
    }
    return {
      ok: Boolean(c.url),
      running: true,
      port,
      url: c.url,
      password: c.password,
      pid,
      log: logPath,
      error: c.url ? undefined : `端口 ${port} 被占着，但日志里没有登录地址——可能是别的程序占的`,
    };
  }

  const t = findToolchain(cfg);
  if (!t.node || !t.cli) return { ok: false, running: false, port, url: "", password: "", pid: 0, log: logPath, error: !t.node ? "没找到 node.exe" : "没找到 CLI 入口" };

  try {
    rmSync(logPath, { force: true });
  } catch {
    /* 删不掉就追加，不影响抓 */
  }
  const fd = openSync(logPath, "a");
  const child = spawn(
    t.node,
    [t.cli, "--serve", "--host", "127.0.0.1", "--port", String(port)],
    {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1", NO_COLOR: "1" },
    },
  );
  child.unref();
  if (child.pid) writeFileSync(pidPath, String(child.pid), "utf8");

  // 最多等 25 秒：端口通 + 日志里出现 Web UI 行
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    const up = await portUp(port);
    if (up) {
      const c = readCreds(logPath);
      if (c.url) return { ok: true, running: true, port, url: c.url, password: c.password, pid: child.pid ?? 0, log: logPath };
    }
  }
  const c = readCreds(logPath);
  const tail = stripAnsi(readFileSync(logPath, "utf8")).split(/\r?\n/).filter(Boolean).slice(-8).join(" / ");
  return {
    ok: Boolean(c.url),
    running: await portUp(port),
    port,
    url: c.url,
    password: c.password,
    pid: child.pid ?? 0,
    log: logPath,
    error: c.url ? undefined : "起了，但日志里没读到 Web UI 那行：" + (tail || "（日志是空的）"),
  };
}

/** 停掉自己起的那个 serve。只认记录里的 pid，不猜。 */
export async function workbuddyServeStop(dataDir: string, port = 8765): Promise<{ ok: boolean; note: string }> {
  const pidPath = join(dataDir, "wb-serve.pid");
  let pid = 0;
  try {
    pid = Number(readFileSync(pidPath, "utf8").trim()) || 0;
  } catch {
    pid = 0;
  }
  if (!pid) return { ok: false, note: "没有记录，说明不是这边起的（或已经停了）" };
  // 先看端口：不在听说明 serve 已经不在了 —— 这时候绝不能按旧 pid 发信号，PID 可能已被系统分给别的程序。
  if (!(await portUp(port))) {
    rmSync(pidPath, { force: true });
    return { ok: true, note: "端口 " + port + " 没在听，serve 已经不在了，记录清掉（没动 pid " + pid + "）" };
  }
  const info = procInfo(pid);
  if (!info.known) return { ok: false, note: "端口 " + port + " 在听，但查不到 pid " + pid + " 的进程身份，没敢动" };
  if (!info.alive) return { ok: false, note: "端口 " + port + " 在听，但记录的进程 " + pid + " 已经不在了（端口是别的程序占的），没动" };
  if (!/--serve/i.test(info.cmd)) return { ok: false, note: "进程 " + pid + " 不是这边起的 serve（命令行里没有 --serve），没动" };
  try {
    process.kill(pid);
  } catch {
    rmSync(pidPath, { force: true });
    return { ok: false, note: "进程 " + pid + " 已经不在了，记录清掉" };
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    if (!(await portUp(port))) {
      rmSync(pidPath, { force: true });
      return { ok: true, note: "停了，端口 " + port + " 已释放" };
    }
  }
  return { ok: false, note: "发了结束信号，但端口 " + port + " 还在听（进程 " + pid + "）" };
}

/** 只查状态，不起任何东西。 */
export async function workbuddyServeStatus(dataDir: string, port = 8765): Promise<ServeInfo> {
  const logPath = join(dataDir, "wb-serve.log");
  const running = await portUp(port);
  if (!running) return { ok: true, running: false, port, url: "", password: "", pid: 0, log: logPath };
  const c = readCreds(logPath);
  let pid = 0;
  try {
    pid = Number(readFileSync(join(dataDir, "wb-serve.pid"), "utf8").trim()) || 0;
  } catch {
    pid = 0;
  }
  return { ok: true, running: true, port, url: c.url, password: c.password, pid, log: logPath };
}

export const wbServeExists = (p: string) => existsSync(p);
