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
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import type { WorkBuddyConfig } from "./workbuddy.ts";
import { findToolchain } from "./workbuddy.ts";
import { IS_WINDOWS, procInfo } from "../../shared/platform.ts";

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

/** wb-serve.pid 记 { pid, created }：created 是「起它之后系统报告的进程创建时间」（毫秒）。
 *  停止前拿它精确比对；老格式（纯数字 / 只有 at）读成 created:0 = 没法确认。 */
function readServePid(pidPath: string): { pid: number; created: number } {
  try {
    const raw = readFileSync(pidPath, "utf8").trim();
    if (raw.startsWith("{")) {
      const j = JSON.parse(raw);
      return { pid: Number(j.pid) || 0, created: Number(j.created) || 0 };
    }
    return { pid: Number(raw) || 0, created: 0 };
  } catch {
    return { pid: 0, created: 0 };
  }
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
    const pid = readServePid(pidPath).pid;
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
  if (!t.node || !t.cli) return { ok: false, running: false, port, url: "", password: "", pid: 0, log: logPath, error: !t.node ? "没找到 node 可执行文件" : "没找到 CLI 入口" };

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
      windowsHide: IS_WINDOWS,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1", NO_COLOR: "1" },
    },
  );
  child.unref();
  // 起手先记 pid。created 要等问过系统（Win32_Process 的创建时间）再回填——
  // 停止时拿它「精确相等」比对，不再用容差去猜是不是同一个进程。
  if (child.pid) writeFileSync(pidPath, JSON.stringify({ pid: child.pid, created: 0, at: Date.now() }), "utf8");
  let serveCreated = 0;
  if (child.pid) {
    const pi = procInfo(child.pid);
    if (pi.known && pi.alive && pi.created) {
      serveCreated = pi.created;
      writeFileSync(pidPath, JSON.stringify({ pid: child.pid, created: serveCreated }), "utf8");
    }
  }

  // 最多等 25 秒：端口通 + 日志里出现 Web UI 行
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    const up = await portUp(port);
    if (up) {
      const c = readCreds(logPath);
      if (c.url) {
        if (!serveCreated && child.pid) {
          const pi = procInfo(child.pid);
          if (pi.known && pi.alive && pi.created) {
            serveCreated = pi.created;
            writeFileSync(pidPath, JSON.stringify({ pid: child.pid, created: serveCreated }), "utf8");
          }
        }
        return { ok: true, running: true, port, url: c.url, password: c.password, pid: child.pid ?? 0, log: logPath };
      }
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
  const rec = readServePid(pidPath);
  const pid = rec.pid;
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
  // 到这儿还不够：别的实例的 --serve 也可能撞上同一个 pid 和端口。
  // 起它的时候记了时刻，拿进程创建时间来对 —— 对不上就是别的进程，只提示，不发信号。
  if (!rec.created || !info.created || info.created !== rec.created) {
    const why = !rec.created ? "pid 文件没记创建时间（老格式，或起的时候没读到）" : "进程创建时间和记录不相等";
    return {
      ok: false,
      note: "端口 " + port + " 在听，pid " + pid + " 也带着 --serve，但没法确认它就是这边起的那个（" + why + "），没发信号。若确定，请手动结束它。",
    };
  }
  try {
    if (IS_WINDOWS) process.kill(pid);
    else {
      // POSIX：优先发信号给整个独立进程组（detached 起的子进程 pgid == pid），避免留下孤儿
      try { process.kill(-pid, "SIGTERM"); } catch { process.kill(pid, "SIGTERM"); }
    }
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
  const pid = readServePid(join(dataDir, "wb-serve.pid")).pid;
  return { ok: true, running: true, port, url: c.url, password: c.password, pid, log: logPath };
}

/** 探一眼网关首页：这版 CLI 是 lite 包，可能根本没带网页界面（页面只有一句 “Web UI is not built”）。
 *  不探的话，页面会给出一个点开就是提示页的死链接，让人以为是插件起错了。 */
export async function workbuddyWebUiBuilt(url: string, password: string): Promise<{ built: boolean; note: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  try {
    const r = await fetch(url, {
      headers: { "x-codebuddy-request": "1", authorization: `Bearer ${password}` },
      signal: ac.signal,
    });
    const html = await r.text();
    if (/Web UI is not built/i.test(html)) {
      return {
        built: false,
        note: "这版 CLI 没带网页界面（lite 包），页面自己写着「Web UI is not built」。网关和 ACP 都是通的，登录态由 CLI 自己保存（~/.workbuddy/auth、~/.codebuddy），派活不靠这个网页。",
      };
    }
    return { built: true, note: "" };
  } catch (e: any) {
    return { built: false, note: "没能读到网关首页：" + (e?.message ?? String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

export const wbServeExists = (p: string) => existsSync(p);
