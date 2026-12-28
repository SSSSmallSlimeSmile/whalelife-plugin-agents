/*! Antigravity 后端 —— 挂在「无头 Codex」插件下面的第三张嘴。
 *
 * 原理：Antigravity（Google 那个 IDE）内置的 language_server.exe 带一组
 * `agentapi` 子命令，能用 REST 一样的方式建对话：
 *
 *   language_server.exe agentapi new-conversation [--model=…] [--title=…] <prompt>
 *
 * 只要两个环境变量：ANTIGRAVITY_LS_ADDRESS（host:port）和 ANTIGRAVITY_CSRF_TOKEN。
 * 这两个值不用猜 —— ~/.gemini/antigravity/daemon/hub_<port>.json 里明写着，
 * 但那份文件有十几个（历史遗留），得挑 pid 还活着、端口真在听的那个。
 *
 * 命令的 stdout 只回一个 conversationId，回答不在那儿。回答落在
 *   ~/.gemini/antigravity/conversations/<id>.db
 * 的 steps 表里，是一段 protobuf：
 *
 *   顶层  f1 = step_type（15 是 agent 的一步）
 *         f20 = 内容子消息，f20/f1 = 回答文本
 *
 * 三条已知的脆弱点，代码按这个防：
 * 1. 端口每次启动都换 —— 每次调用都重扫 hub_*.json，不缓存。
 * 2. 私有 protobuf，版本升级可能改字段号 —— 记住首次连通的 lsVersion，变了在 status 里明说。
 * 3. Antigravity 没开就没有 daemon —— 直接报「没开」，不去猜。
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { IS_MAC, IS_WINDOWS, executableFile, findExecutable, isAlive } from "../../shared/platform.ts";

export type AntigravityConfig = {
  /** 安装根，下面找 resources/bin/language_server.exe。留空按默认位置。 */
  install_dir: string;
  /** 手动指定 host:port。留空就从 hub_*.json 里挑活着的。 */
  address: string;
  /** 手动指定 csrf token。留空同上。 */
  csrf_token: string;
  /** 单次最长等多少秒。 */
  timeout_seconds: number;
  /** 模型档位：flash_lite / flash / pro / 具体 model id。留空用它的默认。 */
  model: string;
  /** 标题前缀，方便在侧边栏里认出来。 */
  title_prefix: string;
  /** 上次连通的 lsVersion，用来发现它升级了。 */
  version_seen: string;
};

export const ANTIGRAVITY_DEFAULTS: AntigravityConfig = {
  install_dir: "",
  address: "",
  csrf_token: "",
  timeout_seconds: 240,
  model: "",
  title_prefix: "kan",
  version_seen: "",
};

export function normalizeAntigravity(raw: any): AntigravityConfig {
  const s = (v: any, d: string) => (typeof v === "string" && v.trim() ? v.trim() : d);
  return {
    install_dir: s(raw?.install_dir, ""),
    address: typeof raw?.address === "string" ? raw.address.trim() : "",
    csrf_token: typeof raw?.csrf_token === "string" && raw.csrf_token.trim().length >= 8 ? raw.csrf_token.trim() : "",
    timeout_seconds:
      Number(raw?.timeout_seconds) > 0
        ? Math.min(1800, Math.floor(Number(raw.timeout_seconds)))
        : ANTIGRAVITY_DEFAULTS.timeout_seconds,
    model: typeof raw?.model === "string" ? raw.model.trim() : "",
    title_prefix: s(raw?.title_prefix, "kan"),
    version_seen: typeof raw?.version_seen === "string" ? raw.version_seen.trim() : "",
  };
}

/** data 根：Windows 下是 %USERPROFILE%\.gemini\antigravity */
export function antigravityHome(): string {
  return join(homedir(), ".gemini", "antigravity");
}

/** 找 language_server（Windows 是 .exe，Linux/macOS 无扩展名）。 */
export function findExe(installDir: string): string | null {
  const name = IS_WINDOWS ? "language_server.exe" : "language_server";
  const cands: string[] = [];
  if (installDir) {
    for (const rel of [
      join("resources", "bin", name),
      join("resources", "bin", "language_server"),
      join("Contents", "Resources", "bin", name),
      join("bin", name),
      name,
    ]) cands.push(join(installDir, rel));
  }
  if (IS_WINDOWS) {
    const local = process.env.LOCALAPPDATA;
    if (local) cands.push(join(local, "Programs", "antigravity", "resources", "bin", name));
    cands.push(join(homedir(), "AppData", "Local", "Programs", "antigravity", "resources", "bin", name));
  } else if (IS_MAC) {
    cands.push("/Applications/Antigravity.app/Contents/Resources/bin/language_server");
    cands.push(join(homedir(), "Applications", "Antigravity.app", "Contents", "Resources", "bin", "language_server"));
    cands.push("/Applications/antigravity.app/Contents/Resources/bin/language_server");
    cands.push("/opt/homebrew/bin/language_server");
  } else {
    cands.push(join(homedir(), ".local", "share", "antigravity", "resources", "bin", "language_server"));
    cands.push("/opt/antigravity/resources/bin/language_server");
    cands.push("/usr/share/antigravity/resources/bin/language_server");
    cands.push(join(homedir(), ".local", "bin", "language_server"));
  }
  const onPath = findExecutable(["language_server", "antigravity-language-server"]);
  if (onPath) cands.push(onPath);
  for (const c of cands) {
    try {
      if (statSync(c).isFile() && (IS_WINDOWS || executableFile(c))) return c;
    } catch {
      /* 继续找下一个 */
    }
  }
  return null;
}

type Daemon = { pid: number; port: number; csrf: string; version: string; file: string; mtime: number };

function pidAlive(pid: number): boolean {
  return isAlive(pid);
}

/** 读 daemon 目录下所有 hub_*.json，挑 pid 活着、mtime 最新的那个。 */
export function findDaemon(cfg?: { address?: string; csrf_token?: string }): Daemon | null {
  if (cfg?.address && cfg?.csrf_token) {
    const port = Number(String(cfg.address).split(":").pop());
    return { pid: 0, port, csrf: cfg.csrf_token, version: "", file: "(手动)", mtime: Date.now() };
  }
  const dir = join(antigravityHome(), "daemon");
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => /^hub_\d+\.json$/.test(n));
  } catch {
    return null;
  }
  const out: Daemon[] = [];
  for (const n of names) {
    const p = join(dir, n);
    try {
      const j = JSON.parse(readFileSync(p, "utf8"));
      const pid = Number(j.pid) || 0;
      const port = Number(j.httpPort) || 0;
      if (!pid || !port || typeof j.csrfToken !== "string") continue;
      if (!pidAlive(pid)) continue;
      out.push({ pid, port, csrf: j.csrfToken, version: String(j.lsVersion ?? ""), file: p, mtime: statSync(p).mtimeMs });
    } catch {
      /* 半截文件，跳过 */
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out[0] ?? null;
}

export type AntigravityStatus = {
  ok: boolean;
  exe: string | null;
  daemon: { port: number; pid: number; version: string; file: string } | null;
  alive: boolean;
  conversations: number;
  version_seen: string;
  version_changed: boolean;
  reason?: string;
};

export async function antigravityStatus(cfg: AntigravityConfig): Promise<AntigravityStatus> {
  const exe = findExe(cfg.install_dir);
  const d = findDaemon(cfg);
  let count = 0;
  try {
    count = readdirSync(join(antigravityHome(), "conversations")).filter((f) => f.endsWith(".db")).length;
  } catch {
    /* 没有就当 0 */
  }
  const version = d?.version ?? "";
  const changed = !!(cfg.version_seen && version && cfg.version_seen !== version);
  let reason: string | undefined;
  if (!exe) reason = "没找到 language_server，Antigravity 可能没装";
  else if (!d) reason = "没找到活着的 daemon。Antigravity 开着吗？";
  return {
    ok: !!exe && !!d,
    exe,
    daemon: d ? { port: d.port, pid: d.pid, version: d.version, file: d.file } : null,
    alive: !!d,
    conversations: count,
    version_seen: cfg.version_seen,
    version_changed: changed,
    reason,
  };
}

/* ---------- protobuf 小工具 ---------- */

function readVarint(b: Buffer, i: number): { v: number; next: number } | null {
  let v = 0n;
  let s = 0n;
  let n = i;
  for (;;) {
    if (n >= b.length) return null;
    const c = b[n++];
    v |= BigInt(c & 0x7f) << s;
    if (!(c & 0x80)) return { v: Number(v), next: n };
    s += 7n;
    if (s > 63n) return null;
  }
}

type Field = { f: number; wire: number; v?: number; sub?: Buffer };

function decodeFields(b: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  while (i < b.length) {
    const key = readVarint(b, i);
    if (!key) break;
    const f = Math.floor(key.v / 8);
    const wire = key.v % 8;
    i = key.next;
    if (wire === 0) {
      const x = readVarint(b, i);
      if (!x) break;
      out.push({ f, wire, v: x.v });
      i = x.next;
    } else if (wire === 2) {
      const l = readVarint(b, i);
      if (!l) break;
      i = l.next;
      if (i + l.v > b.length) break;
      out.push({ f, wire, sub: b.subarray(i, i + l.v) });
      i += l.v;
    } else if (wire === 5) {
      i += 4;
    } else if (wire === 1) {
      i += 8;
    } else break;
  }
  return out;
}

function asText(b: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return null;
  }
}

/** 从一步的 payload 里抽出回答文本：f20 子消息里的 f1。 */
function answerOf(payload: Buffer): string | null {
  const fields = decodeFields(payload);
  const content = fields.find((x) => x.f === 20 && x.sub);
  if (!content?.sub) return null;
  const inner = decodeFields(content.sub);
  const t = inner.find((x) => x.f === 1 && x.sub);
  if (!t?.sub) return null;
  const s = asText(t.sub);
  if (!s) return null;
  const chars = [...s];
  const good = chars.filter((c) => /[\p{L}\p{N}\p{P}\s]/u.test(c)).length;
  if (chars.length === 0 || good / chars.length < 0.9) return null;
  return s;
}

type StepRow = { idx: number; type: number; text: string | null };

function readSteps(dbFile: string, fromIdx = 0): StepRow[] {
  if (!existsSync(dbFile)) return [];
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const rows = db.prepare("select idx, step_payload from steps where idx >= ? order by idx").all(fromIdx) as any[];
    return rows.map((r) => {
      const buf = Buffer.from(r.step_payload);
      const fields = decodeFields(buf);
      const type = fields.find((x) => x.f === 1)?.v ?? 0;
      return { idx: Number(r.idx), type, text: type === 15 ? answerOf(buf) : null };
    });
  } finally {
    db.close();
  }
}

/* ---------- 建对话 ---------- */

/** 跑 new-conversation，只取 stdout 里的 conversationId；进程继续在后台跑完自己退。 */
function startConversation(exe: string, daemon: Daemon, prompt: string, cfg: AntigravityConfig): Promise<{ id: string; tail: string }> {
  return new Promise((resolve, reject) => {
    const args = ["agentapi", "new-conversation"];
    if (cfg.model) args.push(`--model=${cfg.model}`);
    const title = `${cfg.title_prefix}-${new Date().toISOString().slice(5, 16).replace(/[:T]/g, "")}`;
    args.push(`--title=${title}`, prompt);

    const env = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${daemon.port}`,
      ANTIGRAVITY_CSRF_TOKEN: daemon.csrf,
    };
    const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

    let out = "";
    let err = "";
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      const m = out.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
      if (m) settle(() => resolve({ id: m[1], tail: out }));
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    child.on("error", (e) => settle(() => reject(new Error(`起不来 language_server：${e.message}`))));
    child.on("close", (code) => {
      settle(() => {
        const m = out.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
        if (m) resolve({ id: m[1], tail: out });
        else reject(new Error(`new-conversation 退出码 ${code}，没拿到 conversationId${err ? "：" + err.slice(0, 300) : ""}`));
      });
    });

    // 拿到 id 之后不等子进程：它可能还要跑工具。unref 掉，让它自己走完。
    setTimeout(() => {
      try {
        child.unref();
      } catch {
        /* 已经退了 */
      }
    }, 500).unref?.();
  });
}

export type AntigravityResult = {
  ok: boolean;
  answer?: string;
  conversation_id?: string;
  seconds?: number;
  steps?: number;
  version?: string;
  /** 等满时限没等到文本：不是出错，是还没说完，去它自己的会话里核对 */
  timedOut?: boolean;
  error?: string;
};

/** 续聊：跑 agentapi send-message --as-user，把这一句发进已有会话。
 *  它可能一直挂着等回答，所以最多等 3 秒就放它去，回答靠轮询 db。 */
function sendMessage(exe: string, daemon: Daemon, id: string, prompt: string, _cfg: AntigravityConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    // 实测（2.41.1）：--as-user 只有 sidecar（计划任务那类）能用，外部 CLI 调必被拒
    // （"--as-user can only be used by a sidecar"）；--model 也只能配 --as-user 用。
    // 所以续聊只用最朴素的 `send-message <id> <content>`；它会触发那条会话继续回答。
    const args = ["agentapi", "send-message", id, prompt];
    const env = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${daemon.port}`,
      ANTIGRAVITY_CSRF_TOKEN: daemon.csrf,
    };
    const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let err = "";
    let out = "";
    let settled = false;
    const settle = (e?: Error) => {
      if (settled) return;
      settled = true;
      e ? reject(e) : resolve();
    };
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    child.on("error", (e) => settle(new Error(`起不来 language_server：${e.message}`)));
    child.on("close", (code) => {
      if (code === 0) settle();
      else {
        const detail = (err || out).trim().replace(/\s+/g, " ").slice(0, 300);
        settle(new Error(`send-message 退出码 ${code}${detail ? "：" + detail : ""}`));
      }
    });
    setTimeout(() => {
      try {
        child.unref();
      } catch {
        /* 已经退了 */
      }
      settle();
    }, 3000).unref?.();
  });
}

/** 派一句，等它说完，把最后一段回答拿回来。
 *  opts.sessionId 给了就在那个已有会话里续发（agentapi send-message --as-user），不给就新开。 */
export async function antigravityAsk(
  cfg: AntigravityConfig,
  prompt: string,
  opts?: { sessionId?: string },
): Promise<AntigravityResult> {
  const exe = findExe(cfg.install_dir);
  if (!exe) return { ok: false, error: "没找到 language_server。Antigravity 装了没有？" };
  const daemon = findDaemon(cfg);
  if (!daemon) return { ok: false, error: "没找到活着的 Antigravity daemon。先把 IDE 开起来。" };

  const t0 = Date.now();
  const sessionId = typeof opts?.sessionId === "string" ? opts.sessionId.trim() : "";
  let id: string;
  let fromIdx = 0; // 续聊时只看新增的步，不看旧回答
  let maxIdx = -1;
  if (sessionId) {
    id = sessionId;
    const dbFile0 = join(antigravityHome(), "conversations", `${id}.db`);
    if (!existsSync(dbFile0)) {
      return { ok: false, error: `找不到会话 ${id} 的数据库（~/.gemini/antigravity/conversations/${id}.db）` };
    }
    try {
      const rows = readSteps(dbFile0);
      if (rows.length) {
        maxIdx = rows[rows.length - 1].idx;
        fromIdx = maxIdx + 1;
      }
      await sendMessage(exe, daemon, id, prompt, cfg);
    } catch (e: any) {
      return { ok: false, conversation_id: id, error: e?.message ?? String(e) };
    }
  } else {
    try {
      const r = await startConversation(exe, daemon, prompt, cfg);
      id = r.id;
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  }

  const dbFile = join(antigravityHome(), "conversations", `${id}.db`);
  const deadline = t0 + cfg.timeout_seconds * 1000;
  let lastText: string | null = null;
  let lastTextAt = 0;

  // 轮询：等到有文本回答，且之后 1.2 秒没有新动静，认为说完了。
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    let rows: StepRow[] = [];
    try {
      rows = readSteps(dbFile, fromIdx);
    } catch {
      continue; // db 可能刚建、还在锁
    }
    if (rows.length) maxIdx = Math.max(maxIdx, rows[rows.length - 1].idx);
    const withText = rows.filter((r) => r.type === 15 && r.text);
    if (withText.length) {
      const last = withText[withText.length - 1];
      if (last.text !== lastText) {
        lastText = last.text;
        lastTextAt = Date.now();
      }
    }
    if (lastText && Date.now() - lastTextAt > 1200) break;
  }

  if (!lastText) {
    return {
      ok: false,
      timedOut: true,
      conversation_id: id,
      seconds: Math.round((Date.now() - t0) / 100) / 10,
      steps: maxIdx + 1,
      error: `等了 ${cfg.timeout_seconds} 秒没等到文本回答（对话 ${id}，已落 ${maxIdx + 1} 步）`,
    };
  }
  return {
    ok: true,
    answer: lastText.trim(),
    conversation_id: id,
    seconds: Math.round((Date.now() - t0) / 100) / 10,
    steps: maxIdx + 1,
    version: daemon.version || undefined,
  };
}
