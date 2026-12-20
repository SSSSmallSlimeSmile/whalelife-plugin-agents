/*! Marvis 后端 —— 挂在「无头 Codex」插件下面的第二张嘴。
 *
 * 原理：Marvis（腾讯桌面 agent）启动时，主进程会在日志里打一行
 *
 *   AiStarter.GetGatewayToken → {"token":"<uuid>","port":10123}
 *
 * 用这个 token 连 ws://127.0.0.1:<port>/?token=…，发 agent.run，
 * 收 ag_ui_event 流里的 TEXT_MESSAGE_CONTENT，拼出回答。
 *
 * 三条已知的脆弱点，代码按这个防：
 * 1. token 每次启动都变 —— 每次调用都重读日志，不缓存。
 * 2. 私有协议，版本一升级就可能改 —— 记住首次连通的版本号，变了在 status 里明说。
 * 3. Marvis 没开就没有 token —— 直接报「没开」，不去猜。
 */
import net from "node:net";
import crypto from "node:crypto";
import { promises as fsp, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { IS_MAC, IS_WINDOWS } from "../../shared/platform.ts";

export type MarvisConfig = {
  /** 安装根，下面按版本号分子目录。留空用 D:\\Marvis\\Application。 */
  install_dir: string;
  /** 网关端口。留空按日志里报的来。 */
  port: number;
  /** 手填 token。留空就从日志里捞。 */
  token: string;
  /** 单次最长等多少秒。 */
  timeout_seconds: number;
  /** 固定用哪个对话。留空取最近一条。 */
  conversation_id: string;
  /** 上次连通的版本号，用来发现它升级了。 */
  version_seen: string;
  /** Marvis 网关主机，默认 127.0.0.1；局域网/端口转发可填其他主机。 */
  host: string;
};

/** 各平台常见的 Marvis 安装目录（配置留空时按顺序探测）。 */
function defaultInstallDirs(): string[] {
  if (IS_WINDOWS) {
    const local = process.env.LOCALAPPDATA || "";
    return [
      "D:\\Marvis\\Application",
      local ? join(local, "Programs", "Marvis", "Application") : "",
      join(homedir(), "AppData", "Local", "Programs", "Marvis", "Application"),
    ].filter(Boolean);
  }
  if (IS_MAC) {
    return [
      "/Applications/Marvis.app/Contents/Resources",
      join(homedir(), "Applications", "Marvis.app", "Contents", "Resources"),
      join(homedir(), ".config", "Marvis"),
    ];
  }
  return [
    join(homedir(), ".config", "Marvis"),
    join(homedir(), ".local", "share", "Marvis"),
    "/opt/Marvis/Application",
    "/opt/marvis",
  ];
}

export const MARVIS_DEFAULTS: MarvisConfig = {
  install_dir: IS_WINDOWS ? "D:\\Marvis\\Application" : "",
  port: 0,
  token: "",
  timeout_seconds: 90,
  conversation_id: "",
  version_seen: "",
  host: "127.0.0.1",
};

export function normalizeMarvis(raw: any): MarvisConfig {
  return {
    install_dir: typeof raw?.install_dir === "string" && raw.install_dir.trim() ? raw.install_dir.trim() : MARVIS_DEFAULTS.install_dir,
    port: Number(raw?.port) >= 1 && Number(raw?.port) <= 65535 ? Math.floor(Number(raw.port)) : 0,
    token: typeof raw?.token === "string" && raw.token.trim().length >= 8 ? raw.token.trim() : "",
    timeout_seconds: Number(raw?.timeout_seconds) > 0 ? Math.min(300, Math.floor(Number(raw.timeout_seconds))) : MARVIS_DEFAULTS.timeout_seconds,
    conversation_id: typeof raw?.conversation_id === "string" ? raw.conversation_id.trim() : "",
    version_seen: typeof raw?.version_seen === "string" ? raw.version_seen.trim() : "",
    host: typeof raw?.host === "string" && raw.host.trim() ? raw.host.trim() : MARVIS_DEFAULTS.host,
  };
}

const cmpVer = (a: string, b: string) => {
  const pa = a.split(".").map((x) => Number(x) || 0);
  const pb = b.split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/** 找安装目录和版本。搬版本号是常态，不能写死；配置留空/默认枚举各平台常见目录。 */
export function findInstall(dir: string): { root: string; version: string; appDir: string } | null {
  const bases = dir ? [dir] : defaultInstallDirs();
  for (const base of bases) {
    let names: string[] = [];
    try {
      names = readdirSync(base).filter((n) => /^\d+\.\d+/.test(n));
    } catch {
      continue;
    }
    names.sort(cmpVer);
    for (let i = names.length - 1; i >= 0; i--) {
      const appDir = join(base, names[i]);
      try {
        if (!statSync(appDir).isDirectory()) continue;
      } catch {
        continue;
      }
      return { root: base, version: names[i], appDir };
    }
    // 有些平台安装目录是扁平的（没有版本号子目录）
    try {
      if (statSync(base).isDirectory()) return { root: base, version: "", appDir: base };
    } catch {
      /* 继续下一个候选 */
    }
  }
  return null;
}

/**
 * 从文件尾部往前分块扫，块之间留重叠防跨块截断。
 * 原因：1.60.3700.78 的 Marvis.log 几分钟就能写几百 KB，
 * token 那行很快被挤出固定长度的尾部窗口，只读尾巴会漏。
 */
async function scanFromEnd(path: string, needle: string, chunk = 512 * 1024, maxBytes = 64 * 1024 * 1024): Promise<string | null> {
  const overlap = 4096;
  try {
    const fh = await fsp.open(path, "r");
    try {
      const st = await fh.stat();
      let end = st.size;
      const floor = Math.max(0, st.size - maxBytes);
      while (end > floor) {
        const start = Math.max(floor, end - chunk);
        const from = Math.max(floor, start - overlap);
        const len = end - from;
        if (len <= 0) break;
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, from);
        const text = buf.toString("utf8");
        const idx = text.lastIndexOf(needle);
        if (idx >= 0) return text.slice(idx, idx + 600);
        end = start;
      }
      return null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** 候选日志：安装目录、运行库日志、以及 %APPDATA%\Marvis\logs。按修改时间新到旧。 */
function logCandidates(appDir: string): string[] {
  const list: { p: string; t: number }[] = [];
  const push = (p: string) => {
    try {
      const st = statSync(p);
      if (st.isFile() && st.size > 0) list.push({ p, t: st.mtimeMs });
    } catch {
      /* 没有就算了 */
    }
  };
  const pushDir = (d: string, depth = 1) => {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const full = join(d, n);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (depth > 0) pushDir(full, depth - 1);
      } else if (/\.log$/i.test(n)) push(full);
    }
  };
  for (const n of ["Marvis.log", "main.log", "MarvisHost.log", "MarvisAgent.log"]) push(join(appDir, n));
  pushDir(join(appDir, "win32-native", "logs"));
  pushDir(join(appDir, "Library", "Logs"), 2);
  pushDir(join(appDir, "logs"));
  if (IS_WINDOWS) {
    const roaming = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    pushDir(join(roaming, "Marvis", "logs"));
    pushDir(join(roaming, "Marvis", "logs", "Crashpad"), 0);
    // 实测 1.60.3700.78 把日志写在 %LOCALAPPDATA%\Temp\Tencent\Marvis\logs
    pushDir(join(local, "Temp", "Tencent", "Marvis", "logs"));
  } else if (IS_MAC) {
    pushDir(join(homedir(), "Library", "Application Support", "Marvis", "logs"));
    pushDir(join(homedir(), "Library", "Logs", "Marvis"));
  } else {
    pushDir(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Marvis", "logs"));
    pushDir(join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "Marvis", "logs"));
    pushDir("/var/log/marvis");
  }
  return [...new Map(list.sort((a, b) => b.t - a.t).map((x) => [x.p, x])).values()].map((x) => x.p);
}

export type TokenHit = { token: string; port: number; from: string };

const TOKEN_LINE = /ai_starter\|app\|.*(?:AiStarter_GetGatewayToken_|AiStarter_AddGatewayTokenListener|\[AiStarter\.GetGatewayToken\])/;
const TOKEN_VALUE = /\\?"token\\?"\s*:\s*\\?"([0-9a-fA-F][0-9a-fA-F-]{7,})\\?"/;
const TOKEN_PORT = /\\?"port\\?"\s*:\s*(\d{2,5})/;

/**
 * 在一份日志里从尾往前找「真正的」gateway token 行。
 *
 * 只认 app 侧那两行 —— AiStarter_GetGatewayToken / AiStarter_AddGatewayTokenListener
 * （行里带 ai_starter|app|）。聊天流式内容里也会出现 "token":"…" 这种字面量
 * （回答里引用 token 举例时就写过），不看标记会捞到那句里的旧值，握手直接 401。
 */
async function findTokenInFile(path: string, chunk = 512 * 1024, maxBytes = 64 * 1024 * 1024): Promise<TokenHit | null> {
  const overlap = 8192;
  try {
    const fh = await fsp.open(path, "r");
    try {
      const st = await fh.stat();
      let end = st.size;
      const floor = Math.max(0, st.size - maxBytes);
      while (end > floor) {
        const start = Math.max(floor, end - chunk);
        const from = Math.max(floor, start - overlap);
        const len = end - from;
        if (len <= 0) break;
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, from);
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          if (!TOKEN_LINE.test(line)) continue;
          const m = line.match(TOKEN_VALUE);
          if (!m) continue;
          const pm = line.match(TOKEN_PORT);
          return { token: m[1], port: pm ? Number(pm[1]) : 10123, from: path };
        }
        end = start;
      }
      return null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * 从日志里捞网关 token。取最后一次出现的那条 —— token 每次启动都变，
 * 旧的留着没用，拿最新的才连得上。
 */
export async function findToken(appDir: string): Promise<TokenHit | null> {
  for (const file of logCandidates(appDir)) {
    const hit = await findTokenInFile(file);
    if (hit) return hit;
  }
  return null;
}

export type WsApi = {
  send(obj: any): void;
  call(event: string, payload: any, opts?: { timeout?: number }): Promise<any>;
  on(fn: (m: any) => void): () => void;
  close(): void;
};

/** 最小 WebSocket 客户端：不引第三方库，自己组帧。 */
export function wsConnect(port: number, token: string, host = "127.0.0.1", handshakeMs = 10_000): Promise<WsApi> {
  return new Promise((resolveP, rejectP) => {
    let settled = false;
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      try {
        s.destroy();
      } catch {
        /* 已经断了 */
      }
      rejectP(e);
    };
    const s = net.connect(port, host);
    s.setTimeout(handshakeMs, () => fail(new Error(`连 ${host}:${port} 超时 —— Marvis 开着吗`)));
    let hs = false;
    let buf = Buffer.alloc(0);
    const listeners: ((m: any) => void)[] = [];
    const api: WsApi = {
      send(obj) {
        const p = Buffer.from(JSON.stringify(obj), "utf8");
        const m = crypto.randomBytes(4);
        let h: Buffer;
        if (p.length < 126) h = Buffer.from([0x81, 0x80 | p.length]);
        else {
          h = Buffer.alloc(4);
          h[0] = 0x81;
          h[1] = 0x80 | 126;
          h.writeUInt16BE(p.length, 2);
        }
        const masked = Buffer.from(p);
        for (let i = 0; i < masked.length; i++) masked[i] ^= m[i % 4];
        try {
          s.write(Buffer.concat([h, m, masked]));
        } catch {
          /* 对端关了 */
        }
      },
      call(event, payload, opts) {
        const rid = `${Date.now() % 1e6}${Math.floor(Math.random() * 1000)}`;
        const timeout = opts?.timeout ?? 30_000;
        return new Promise((res) => {
          let done = false;
          const off = api.on((msg) => {
            if (done) return;
            if (msg && msg.type === "ack" && msg.requestId === rid) {
              done = true;
              off();
              res(msg);
            }
          });
          setTimeout(() => {
            if (done) return;
            done = true;
            off();
            res({ timeout: true });
          }, timeout);
          api.send({ event, requestId: rid, payload });
        });
      },
      on(fn) {
        listeners.push(fn);
        return () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      close() {
        try {
          s.destroy();
        } catch {
          /* 已经断了 */
        }
      },
    };

    const parse = () => {
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        const b1 = buf[1];
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1) {
          let msg: any;
          try {
            msg = JSON.parse(payload.toString("utf8"));
          } catch {
            continue;
          }
          for (const fn of [...listeners]) fn(msg);
        } else if (op === 8) {
          api.close();
        }
      }
    };

    s.on("connect", () => {
      s.write(
        `GET /?token=${token} HTTP/1.1\r\nHost: ${host}:${port}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let headBuf = Buffer.alloc(0);
    s.on("data", (d) => {
      if (!hs) {
        // 握手响应可能被拆成几个 TCP 包：先攒着，别把半个头丢掉干等超时。
        headBuf = Buffer.concat([headBuf, d]);
        const i = headBuf.indexOf("\r\n\r\n");
        if (i < 0) {
          if (headBuf.length > 65536) fail(new Error("握手响应头太长"));
          return;
        }
        const head = headBuf.subarray(0, i).toString();
        if (!/ 101 /.test(head.split("\r\n")[0] + " ")) return fail(new Error("握手被拒：" + head.split("\r\n")[0]));
        hs = true;
        settled = true;
        buf = headBuf.subarray(i + 4);
        s.setTimeout(0);
        parse();
        resolveP(api);
        return;
      }
      buf = Buffer.concat([buf, d]);
      parse();
    });
    s.on("error", (e) => fail(new Error(`连不上 ${host}:${port} —— ${e.message}`)));
    s.on("close", () => fail(new Error("连接被关掉了")));
  });
}

export type MarvisReply = {
  ok: boolean;
  text?: string;
  conversation_id?: string | null;
  seconds?: number;
  version?: string;
  version_changed?: { from: string; to: string } | null;
  token_from?: string;
  error?: string;
};

/** 发一句话，等它说完。 */
export async function marvisAsk(cfg: MarvisConfig, prompt: string): Promise<MarvisReply> {
  const inst = cfg.token
    ? findInstall(cfg.install_dir) ?? { root: "(手动/局域网 token)", version: "", appDir: "" }
    : findInstall(cfg.install_dir);
  if (!inst) return { ok: false, error: `没找到 Marvis 安装目录：${cfg.install_dir || "（未配置，请在设置里填安装目录；局域网可用手填 token + host + port）"}` };

  let token = cfg.token;
  let port = cfg.port || 10123;
  let tokenFrom = "配置里填的";
  if (!token) {
    const hit = await findToken(inst.appDir);
    if (!hit) return { ok: false, error: `Marvis 没在跑吧——日志里找不到网关 token（找过 ${inst.appDir} 和本机用户日志目录）。先把 Marvis 打开。` };
    token = hit.token;
    port = cfg.port || hit.port;
    tokenFrom = hit.from;
  }

  let api: WsApi;
  try {
    api = await wsConnect(port, token, cfg.host || "127.0.0.1");
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e), version: inst.version, token_from: tokenFrom };
  }

  try {
    let cid = cfg.conversation_id;
    if (!cid) {
      const r = await api.call("agent.action", { action: "conversations.list", limit: 1 }, { timeout: 10_000 });
      cid = r?.data?.data?.conversations?.[0]?.conversation_id ?? "";
      if (!cid) return { ok: false, error: "连上了，但拿不到任何对话 id（conversations.list 空）" };
    }

    let out = "";
    let finished = false;
    let runError = "";
    const off = api.on((m) => {
      if (m?.event === "ag_ui_event") {
        const t = m.data?.type;
        if (t === "TEXT_MESSAGE_CONTENT" && typeof m.data?.delta === "string") out += m.data.delta;
        else if (t === "RUN_FINISHED") finished = true;
        else if (t === "RUN_ERROR") {
          finished = true;
          runError = String(m.data?.message ?? m.data?.error ?? "RUN_ERROR");
        }
      } else if (m?.event === "agent.run" && m.type === "ack" && m.data?.ok === false) {
        finished = true;
        runError = String(m.data?.message ?? m.data?.error ?? "ack 里 ok=false");
      }
    });

    const t0 = Date.now();
    const ack = await api.call("agent.run", { conversation_id: cid, message: prompt }, { timeout: 20_000 });
    if (ack?.timeout) {
      off();
      return { ok: false, error: "发出去了，但 20 秒没收到 ack", version: inst.version, token_from: tokenFrom };
    }

    const limitMs = Math.max(5, cfg.timeout_seconds) * 1000;
    while (!finished && Date.now() - t0 < limitMs) await new Promise((r) => setTimeout(r, 250));
    off();

    const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
    const versionChanged =
      cfg.version_seen && cfg.version_seen !== inst.version ? { from: cfg.version_seen, to: inst.version } : null;

    if (runError) return { ok: false, error: runError, conversation_id: cid, seconds, version: inst.version, version_changed: versionChanged, token_from: tokenFrom };
    if (!out.trim()) {
      return {
        ok: false,
        error: finished ? "它结束了，但一个字没说（可能是纯工具调用，或这一步没内容）" : `等了 ${seconds} 秒还没说完`,
        conversation_id: cid,
        seconds,
        version: inst.version,
        version_changed: versionChanged,
        token_from: tokenFrom,
      };
    }
    return { ok: true, text: out.trim(), conversation_id: cid, seconds, version: inst.version, version_changed: versionChanged, token_from: tokenFrom };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e), version: inst.version, token_from: tokenFrom };
  } finally {
    api.close();
  }
}

/** 看一眼现状：装在哪、跑着没有、token 拿不拿得到、额度多少。不起会话。 */
export async function marvisStatus(cfg: MarvisConfig): Promise<any> {
  const inst = cfg.token
    ? findInstall(cfg.install_dir) ?? { root: "(手动/局域网 token)", version: "", appDir: "" }
    : findInstall(cfg.install_dir);
  if (!inst) {
    return { ok: false, error: `没找到 Marvis 安装目录：${cfg.install_dir || "（未配置，请在设置里填安装目录；局域网可用手填 token + host + port）"}`, install_dir: cfg.install_dir };
  }
  const hit = cfg.token ? { token: cfg.token, port: cfg.port || 10123, from: "配置里填的" } : await findToken(inst.appDir);
  const out: any = {
    ok: true,
    install_dir: inst.root,
    version: inst.version,
    version_seen: cfg.version_seen || null,
    version_changed: cfg.version_seen && cfg.version_seen !== inst.version ? { from: cfg.version_seen, to: inst.version } : null,
    token: hit ? { found: true, port: hit.port, from: hit.from } : { found: false, note: "日志里没找到——Marvis 开着吗" },
  };
  if (!hit) return out;

  let api: WsApi | null = null;
  try {
    api = await wsConnect(hit.port, hit.token, cfg.host || "127.0.0.1", 4000);
    out.connected = true;
    const w = await api.call("agent.action", { action: "token.wallet" }, { timeout: 8000 });
    out.wallet = w?.data?.data ?? w?.data ?? null;
  } catch (e: any) {
    out.connected = false;
    out.connect_error = String(e?.message ?? e);
  } finally {
    api?.close();
  }
  return out;
}

/** 列 Marvis 的会话列表。WS 的 conversations.list 实测支持 limit，回 total / has_more / next_cursor。 */
export async function listConversations(
  cfg: MarvisConfig,
  limit = 30,
): Promise<{ ok: boolean; items?: any[]; total?: number; has_more?: boolean; error?: string }> {
  const inst = cfg.token
    ? findInstall(cfg.install_dir) ?? { root: "(手动/局域网 token)", version: "", appDir: "" }
    : findInstall(cfg.install_dir);
  if (!inst) return { ok: false, error: `没找到 Marvis 安装目录：${cfg.install_dir || "（未配置，请在设置里填安装目录；局域网可用手填 token + host + port）"}` };
  let token = cfg.token;
  let port = cfg.port || 10123;
  if (!token) {
    const hit = await findToken(inst.appDir);
    if (!hit) return { ok: false, error: "Marvis 没在跑吧——日志里找不到网关 token。先把 Marvis 打开。" };
    token = hit.token;
    port = cfg.port || hit.port;
  }
  let api: WsApi | null = null;
  try {
    api = await wsConnect(port, token, cfg.host || "127.0.0.1", 4000);
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
    const r = await api.call("agent.action", { action: "conversations.list", limit: n }, { timeout: 10_000 });
    if (r?.timeout) return { ok: false, error: "要会话列表超时了" };
    const d = r?.data?.data ?? r?.data ?? {};
    const items = Array.isArray(d.conversations)
      ? d.conversations
          .map((c: any) => ({
            conversation_id: String(c?.conversation_id ?? c?.id ?? ""),
            title: typeof c?.title === "string" ? c.title : "",
            updated_at: c?.updated_at ?? "",
            created_at: c?.created_at ?? "",
            status: c?.status ?? "",
            unread_count: Number(c?.unread_count ?? 0),
          }))
          .filter((c: any) => c.conversation_id)
      : [];
    return { ok: true, items, total: Number(d.total ?? items.length), has_more: !!d.has_more };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    api?.close();
  }
}
