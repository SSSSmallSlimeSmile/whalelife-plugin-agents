/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! 跨平台（Windows / Linux / macOS）小工具：路径查找、进程信息、进程树结束。
 *  只依赖 Node 内置模块，供 sub/ 下各无头代理子插件共用。
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export const IS_WINDOWS = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
export const IS_LINUX = process.platform === "linux";

export type ProcInfo = { known: boolean; alive: boolean; cmd: string; created: number };

/** 是否是可执行/普通文件（POSIX 需要 X_OK；Windows 只有文件属性）。 */
export function executableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (!IS_WINDOWS) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在 PATH 和额外目录里按候选命令名查找可执行文件。 */
export function findExecutable(names: string[], extraDirs: string[] = []): string | null {
  const exts = IS_WINDOWS
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").map((x) => x.trim()).filter(Boolean)
    : [""];
  const variants = new Set<string>();
  for (const name of names) {
    if (!name) continue;
    for (const ext of exts) {
      variants.add(IS_WINDOWS && ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? name + ext : name);
    }
  }
  const dirs = [...(process.env.PATH || "").split(delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    for (const name of variants) {
      const full = join(dir, name);
      if (executableFile(full)) return full;
    }
  }
  return null;
}

/** 平台相关的“用户配置根目录”。 */
export function configHome(): string {
  if (IS_WINDOWS) return process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  if (IS_MAC) return join(homedir(), "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function dataHome(): string {
  if (IS_WINDOWS) return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  if (IS_MAC) return join(homedir(), "Library", "Application Support");
  return process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
}

export function cacheHome(): string {
  if (IS_WINDOWS) return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  if (IS_MAC) return join(homedir(), "Library", "Caches");
  return process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
}

export function isAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/**
 * 取一个 pid 的进程身份（命令行、创建时间毫秒）。known=false 表示没查成。
 * Windows 走 PowerShell/CIM；Linux 读 /proc；macOS 或 /proc 不可用时退回 ps。
 */
export function procInfo(pid: number): ProcInfo {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { known: true, alive: false, cmd: "", created: 0 };

  if (IS_WINDOWS) {
    for (const sh of ["pwsh", "powershell"]) {
      const ps =
        '$e = [datetime]::new(1970,1,1,0,0,0,[System.DateTimeKind]::Utc); $p = Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '"; ' +
        'if ($p) { $o = [ordered]@{ cmd = [string]$p.CommandLine; created = [int64](($p.CreationDate.ToUniversalTime() - $e).TotalMilliseconds) }; $o | ConvertTo-Json -Compress }';
      let r: any;
      try {
        r = spawnSync(sh, ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 10000 });
      } catch {
        continue;
      }
      if (!r || r.error || r.status !== 0) continue;
      const text = String(r.stdout ?? "").trim();
      if (!text) return { known: true, alive: false, cmd: "", created: 0 };
      try {
        const j = JSON.parse(text.split(/\r?\n/).pop() ?? text);
        return { known: true, alive: true, cmd: String(j.cmd ?? ""), created: Number(j.created) || 0 };
      } catch {
        continue;
      }
    }
    return { known: false, alive: false, cmd: "", created: 0 };
  }

  if (IS_LINUX) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`).toString("utf8").replace(/\0/g, " ").trim();
      let created = 0;
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        // /proc/<pid>/stat: comm 后面从 state(field 3) 开始；starttime 是 field 22 -> index 19
        const fields = stat.slice(close + 2).split(" ");
        const ticks = Number(fields[19]);
        const btime = Number(
          readFileSync("/proc/stat", "utf8")
            .split("\n")
            .find((line) => line.startsWith("btime "))
            ?.slice(6)
            .trim() || 0,
        );
        if (Number.isFinite(ticks) && btime) created = Math.round((btime + ticks / 100) * 1000);
      } catch {
        /* 拿不到创建时间不影响 cmdline */
      }
      return { known: true, alive: true, cmd, created };
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ESRCH") return { known: true, alive: false, cmd: "", created: 0 };
      // /proc 不可用（容器限制等）时继续走下面的 ps
    }
  }

  try {
    const r = spawnSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "command="], { encoding: "utf8", timeout: 10000 });
    if (r.error) return { known: false, alive: false, cmd: "", created: 0 };
    if (r.status !== 0) return { known: true, alive: false, cmd: "", created: 0 };
    const out = String(r.stdout ?? "").trim();
    if (!out) return { known: true, alive: false, cmd: "", created: 0 };
    const parts = out.split(/\s+/);
    // lstart 固定 5 段：Wed Dec 17 22:00:00 2026
    const created = new Date(parts.slice(0, 5).join(" ")).getTime();
    return {
      known: true,
      alive: true,
      cmd: parts.slice(5).join(" "),
      created: Number.isFinite(created) ? created : 0,
    };
  } catch {
    return { known: false, alive: false, cmd: "", created: 0 };
  }
}

/** 结束整棵进程树。Windows 用 taskkill /T /F；POSIX 优先杀进程组（detached 子进程的 pgid == pid）。 */
export function killTree(pid: number, options: { force?: boolean } = {}): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (IS_WINDOWS) {
    try {
      const r = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true, timeout: 15000 });
      return r.status === 0;
    } catch {
      return false;
    }
  }
  const signal = options.force ? "SIGKILL" : "SIGTERM";
  let ok = false;
  try {
    process.kill(-pid, signal);
    ok = true;
  } catch {
    /* 不是进程组或已经退出 */
  }
  try {
    process.kill(pid, signal);
    ok = true;
  } catch {
    /* 已经退出 */
  }
  return ok;
}

/** 手动结束命令的提示文本（给用户看）。 */
export function manualKillHint(pid: number): string {
  return IS_WINDOWS ? `taskkill /PID ${pid} /T /F` : `kill -TERM -${pid} || kill -TERM ${pid}`;
}
