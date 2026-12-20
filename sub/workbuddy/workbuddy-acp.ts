/*! WorkBuddy 的 ACP 通道 —— 走 `--serve` 网关的 HTTP（JSON-RPC over SSE）。
 *
 * 跟 CLI 的 `-p` 比，ACP 多一点东西：会话有 id，能接着聊；也能列出会话。
 * `-p` 是一句一问、不留 id，没法续。
 *
 * 协议（2026-12-15 实测，CLI 2.185.0 / 5.13.1）：
 *   1. POST /api/v1/acp/connect              → { connectionId, sessionToken }
 *   2. POST /api/v1/acp  method=initialize
 *   3. POST /api/v1/acp  method=session/new   → { sessionId }
 *      或 method=session/load { sessionId }（续聊，先回放历史）
 *   4. POST /api/v1/acp  method=session/prompt → SSE: session/update(agent_message_chunk)
 *                                                 + 最后一条 result { stopReason }
 *   5. DELETE /api/v1/acp（带 acp-connection-id）关连接
 *
 * 认证：请求头 `x-codebuddy-request: 1` + `Authorization: Bearer <网关密码>`。
 * 网关密码在 ~/.codebuddy/settings.json 的 gateway.password，不是每次启动都变的。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { WorkBuddyConfig } from "./workbuddy.ts";
import { IS_MAC, IS_WINDOWS } from "../../shared/platform.ts";

export type AcpReady = { ok: boolean; error?: string; pid?: number };

export type AcpRunResult = {
  ok: boolean;
  text?: string;
  session_id?: string;
  resumed?: boolean;
  stop_reason?: string;
  seconds?: number;
  error?: string;
};

export function acpBase(cfg: WorkBuddyConfig): string {
  if (cfg.acp_url) return cfg.acp_url.replace(/\/+$/, "");
  return `http://127.0.0.1:${cfg.port || 8765}`;
}

/** 先用设置里填的网关密码；留空再读本机 ~/.codebuddy/settings.json。 */
function gatewayPasswordFor(cfg: WorkBuddyConfig): string {
  return cfg.gateway_password || readGatewayPassword();
}

/** 网关密码：~/.codebuddy/settings.json → gateway.password。只读，不发请求。 */
export function readGatewayPassword(): string {
  const candidates = [join(homedir(), ".codebuddy", "settings.json")];
  if (!IS_WINDOWS) {
    const configBase = IS_MAC ? join(homedir(), "Library", "Application Support") : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    candidates.push(join(configBase, "codebuddy", "settings.json"));
    candidates.push(join(configBase, "CodeBuddy", "settings.json"));
  }
  for (const file of candidates) {
    try {
      const raw = readFileSync(file, "utf8");
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const j = JSON.parse(text);
      const pw = j?.gateway?.password;
      if (typeof pw === "string" && pw.trim()) return pw.trim();
    } catch {
      /* 试下一个候选路径 */
    }
  }
  return "";
}

async function f(url: string, init: any, ms: number): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1000, ms));
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 网关在不在、密码读不读得到。只读，不改任何东西。 */
export async function workbuddyAcpReady(cfg: WorkBuddyConfig): Promise<AcpReady> {
  const base = acpBase(cfg);
  const pw = gatewayPasswordFor(cfg);
  if (!pw) return { ok: false, error: "读不到网关密码（设置里填 gateway_password，或本机 ~/.codebuddy/settings.json 的 gateway.password 为空/缺失）" };
  try {
    const r = await f(base + "/api/v1/health", { headers: { "x-codebuddy-request": "1", authorization: `Bearer ${pw}` } }, 4000);
    if (!r.ok) return { ok: false, error: `网关健康检查 HTTP ${r.status}` };
    const j: any = await r.json();
    return { ok: true, pid: Number(j?.data?.pid ?? 0) || undefined };
  } catch (e: any) {
    return { ok: false, error: "网关没在跑（" + base + "）：" + (e?.message ?? String(e)) };
  }
}

/** 解析 SSE 响应：`event: message` + `data: {json}`。没有 data 行时试一次整段 JSON。 */
function parseSse(text: string): any[] {
  const out: any[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    if (!dataLines.length) continue;
    try {
      out.push(JSON.parse(dataLines.join("\n")));
    } catch {
      /* 非 JSON 的行跳过 */
    }
  }
  if (!out.length) {
    try {
      const j = JSON.parse(text);
      if (j && typeof j === "object") out.push(j);
    } catch {
      /* 不是 JSON 就算了 */
    }
  }
  return out;
}

/** 走 ACP 派一句。不传 sessionId 就新开一条会话；传了就先 session/load 接着聊。 */
export async function workbuddyAcpRun(
  cfg: WorkBuddyConfig,
  prompt: string,
  opts: { sessionId?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<AcpRunResult> {
  const base = acpBase(cfg);
  const pw = gatewayPasswordFor(cfg);
  const t0 = Date.now();
  const secs = () => Math.round((Date.now() - t0) / 100) / 10;
  if (!pw) return { ok: false, error: "读不到网关密码（~/.codebuddy/settings.json 的 gateway.password 为空或缺失）" };
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 180000;
  const H0: Record<string, string> = { "x-codebuddy-request": "1", authorization: `Bearer ${pw}`, "content-type": "application/json" };

  let connectionId = "";
  let sessionToken = "";
  let connHeaders: Record<string, string> = {};
  try {
    const cr = await f(base + "/api/v1/acp/connect", { method: "POST", headers: H0, body: "{}" }, 15000);
    const cj: any = await cr.json();
    if (!cr.ok || !cj?.connectionId) {
      return { ok: false, error: `ACP connect 失败 HTTP ${cr.status}：${JSON.stringify(cj).slice(0, 200)}`, seconds: secs() };
    }
    connectionId = String(cj.connectionId);
    sessionToken = String(cj.sessionToken ?? "");
    connHeaders = { ...H0, accept: "application/json, text/event-stream", "acp-connection-id": connectionId, "acp-session-token": sessionToken };
  } catch (e: any) {
    return { ok: false, error: "连不上 ACP 网关：" + (e?.message ?? String(e)), seconds: secs() };
  }

  let id = 0;
  const rpc = async (method: string, params: any, ms: number) => {
    const r = await f(base + "/api/v1/acp", { method: "POST", headers: connHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }, ms);
    const text = await r.text();
    const msgs = parseSse(text);
    const err = msgs.find((m) => m && m.error);
    if (r.status !== 200) {
      return { ok: false as const, msgs, error: `${method} HTTP ${r.status}：${err?.error?.message ?? text.slice(0, 200)}` };
    }
    if (err) return { ok: false as const, msgs, error: `${method} 报错：${err.error?.message ?? JSON.stringify(err.error).slice(0, 200)}` };
    return { ok: true as const, msgs, result: msgs.find((m) => m && m.result !== undefined)?.result };
  };

  try {
    const ini = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "whalelife", version: "1" } }, 15000);
    if (!ini.ok) return { ok: false, error: ini.error, seconds: secs() };

    const cwd = opts.cwd || process.cwd();
    let sessionId = "";
    let resumed = false;
    if (opts.sessionId) {
      const ld = await rpc("session/load", { sessionId: opts.sessionId, cwd, mcpServers: [] }, 30000);
      if (ld.ok) {
        sessionId = opts.sessionId;
        resumed = true;
      } else if (/not found|unknown|no such|不存在/i.test(ld.error || "")) {
        // 那条会话找不到就新开一条，别把整次派活搭进去
        const nw = await rpc("session/new", { cwd, mcpServers: [] }, 30000);
        if (!nw.ok) return { ok: false, error: nw.error, seconds: secs() };
        sessionId = String(nw.result?.sessionId ?? "");
      } else {
        return { ok: false, error: ld.error, seconds: secs() };
      }
    } else {
      const nw = await rpc("session/new", { cwd, mcpServers: [] }, 30000);
      if (!nw.ok) return { ok: false, error: nw.error, seconds: secs() };
      sessionId = String(nw.result?.sessionId ?? "");
    }
    if (!sessionId) return { ok: false, error: "ACP 没给出会话 id", seconds: secs() };

    const pr = await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, timeoutMs);
    if (!pr.ok) return { ok: false, error: pr.error, session_id: sessionId, seconds: secs() };

    const chunks: string[] = [];
    for (const m of pr.msgs as any[]) {
      const u = m?.params?.update;
      if (u?.sessionUpdate === "agent_message_chunk" && typeof u?.content?.text === "string") chunks.push(u.content.text);
    }
    const text = chunks.join("").trim();
    const stop = pr.result?.stopReason;
    return {
      ok: true,
      text: text.slice(0, 20000) || "（它没说话）",
      session_id: sessionId,
      resumed: resumed || undefined,
      stop_reason: typeof stop === "string" ? stop : undefined,
      seconds: secs(),
    };
  } catch (e: any) {
    const msg = e?.name === "AbortError" ? "ACP 请求超时" : (e?.message ?? String(e));
    return { ok: false, error: "ACP 调用失败：" + msg, seconds: secs() };
  } finally {
    try {
      await f(
        base + "/api/v1/acp",
        { method: "DELETE", headers: { ...H0, "acp-connection-id": connectionId, ...(sessionToken ? { "acp-session-token": sessionToken } : {}) } },
        5000,
      );
    } catch {
      /* 关不掉不影响这次结果 */
    }
  }
}

/** 列会话（需网关在跑）。GET /api/v1/sessions?cwd=*，按更新时间倒序。 */
export async function workbuddyAcpSessions(cfg: WorkBuddyConfig, limit = 20): Promise<{ ok: boolean; items?: any[]; error?: string }> {
  const base = acpBase(cfg);
  const pw = gatewayPasswordFor(cfg);
  if (!pw) return { ok: false, error: "读不到网关密码（设置里填 gateway_password，或本机 ~/.codebuddy/settings.json）" };
  try {
    const r = await f(base + "/api/v1/sessions?cwd=*", { headers: { "x-codebuddy-request": "1", authorization: `Bearer ${pw}` } }, 8000);
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
    const j: any = await r.json();
    const list: any[] = Array.isArray(j?.data?.sessions) ? j.data.sessions : [];
    const items = list.slice(0, limit).map((s) => ({
      id: String(s.id ?? ""),
      name: String(s.name ?? "").slice(0, 60),
      messageCount: Number(s.messageCount ?? 0),
      cwd: String(s.cwd ?? ""),
      updatedAt: Number(s.updatedAt ?? 0),
      when: s.updatedAt ? new Date(Number(s.updatedAt)).toLocaleString("zh-CN", { hour12: false }) : "",
    }));
    return { ok: true, items };
  } catch (e: any) {
    return { ok: false, error: "读不到会话列表：" + (e?.message ?? String(e)) };
  }
}
