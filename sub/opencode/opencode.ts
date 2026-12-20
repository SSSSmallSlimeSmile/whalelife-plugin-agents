/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! WhaleLife「无头 OpenCode」—— OpenCode Desktop / CLI 封装
 *
 * 主通道：OpenCode 本地 HTTP API（+ Basic Auth）
 *   - OpenCode Desktop 的后台服务（或 `opencode serve`）监听一个 HTTP 端口，
 *     认证是 Basic user=opencode，密码在该机的 service.json 里。
 *   - 本机（Windows / Linux / macOS）自动读 service.json 发现地址和密码；
 *     局域网/容器访问只需在设置里填 server_url（如 http://192.168.1.11:28894）
 *     和服务密码，不需要在 WL 容器里安装 OpenCode。
 *   - 一次任务：POST /api/session 建会话 → POST /api/session/:id/prompt 发消息 →
 *     POST /api/experimental/session/:id/wait 等完成 → GET /api/session/:id/message 取回答。
 *
 * 回退通道：本机有 opencode / opencode-cli 时，可以走 `opencode run --format json`
 *   （仅在未显式配置 server_url 且 HTTP 自动发现失败时启用，可用 fallback_cli 关闭）。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { IS_MAC, IS_WINDOWS, cacheHome, dataHome, executableFile, findExecutable, killTree } from "../../shared/platform.ts";

export type OpenCodeConfig = {
  /** OpenCode HTTP 服务地址；留空自动发现本机 service.json。局域网可填 http://<主机>:28894 */
  server_url: string;
  /** HTTP Basic 密码（OpenCode 的 service.json 里的 password）；留空尝试读本机 service.json */
  password: string;
  /** HTTP Basic 用户名，默认 opencode */
  username: string;
  /** 未显式配置 server_url 且 HTTP 不可用时，是否允许退回本机 CLI */
  fallback_cli: boolean;
  /** opencode / opencode-cli 可执行文件路径（仅 CLI 回退用）。留空自动找。 */
  cli_path: string;
  /** 默认工作目录（HTTP 模式下是 OpenCode 服务所在机器上的路径）。留空用 data/work 或服务默认。 */
  default_cwd: string;
  /** 默认模型（provider/model，可带 #variant）。留空用 OpenCode 自己的默认。 */
  model: string;
  /** 默认 agent 名称。留空用 OpenCode 自己的默认。 */
  agent: string;
  /** 单次最多等多少秒，超时中断/杀进程。 */
  timeout_seconds: number;
  /** 自动批准未明确拒绝的权限。 */
  auto_approve: boolean;
  /** CLI 回退时传 --standalone（使用私有服务，不连接/启动桌面共享后台服务）。 */
  standalone: boolean;
};

export const OPENCODE_DEFAULTS: OpenCodeConfig = {
  server_url: "",
  password: "",
  username: "opencode",
  fallback_cli: true,
  cli_path: "",
  default_cwd: "",
  model: "",
  agent: "",
  timeout_seconds: 300,
  auto_approve: true,
  standalone: false,
};

export function normalizeOpenCode(raw: any): OpenCodeConfig {
  const url = typeof raw?.server_url === "string" ? raw.server_url.trim().replace(/\/+$/, "") : "";
  return {
    server_url: url,
    password: typeof raw?.password === "string" ? raw.password.trim() : "",
    username: typeof raw?.username === "string" && raw.username.trim() ? raw.username.trim() : OPENCODE_DEFAULTS.username,
    fallback_cli: raw?.fallback_cli === undefined ? OPENCODE_DEFAULTS.fallback_cli : raw.fallback_cli === true,
    cli_path: typeof raw?.cli_path === "string" ? raw.cli_path.trim() : "",
    default_cwd: typeof raw?.default_cwd === "string" ? raw.default_cwd.trim() : "",
    model: typeof raw?.model === "string" ? raw.model.trim() : "",
    agent: typeof raw?.agent === "string" ? raw.agent.trim() : "",
    timeout_seconds:
      Number(raw?.timeout_seconds) > 0 ? Math.min(3600, Math.floor(Number(raw.timeout_seconds))) : OPENCODE_DEFAULTS.timeout_seconds,
    auto_approve: raw?.auto_approve === undefined ? OPENCODE_DEFAULTS.auto_approve : raw.auto_approve === true,
    standalone: raw?.standalone === true,
  };
}

/* ============================ HTTP 服务发现 ============================ */

export type OpenCodeServer = {
  baseUrl: string;
  username: string;
  password: string;
  source: string; // config | env | local-service | local-state
};

type LocalService = { baseUrl: string; password: string; source: string; pid: number };

function normalizeBaseUrl(raw: string): string {
  let s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  try {
    const u = new URL(s);
    // 监听在 0.0.0.0 / :: 的服务，本机访问要用回环地址
    if (u.hostname === "0.0.0.0") u.hostname = "127.0.0.1";
    else if (u.hostname === "::" || u.hostname === "[::]") u.hostname = "[::1]";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return s.replace(/\/+$/, "");
  }
}

function localServiceFiles(): Array<{ file: string; source: string }> {
  const home = homedir();
  const configDirs = [
    process.env.XDG_CONFIG_HOME,
    join(home, ".config"),
    IS_MAC ? join(home, "Library", "Application Support") : "",
    IS_WINDOWS ? process.env.APPDATA || "" : "",
  ].filter(Boolean) as string[];
  const stateDirs = [
    process.env.XDG_STATE_HOME,
    join(home, ".local", "state"),
    IS_MAC ? join(home, "Library", "Application Support") : "",
    IS_WINDOWS ? process.env.LOCALAPPDATA || "" : "",
  ].filter(Boolean) as string[];
  const out: Array<{ file: string; source: string }> = [];
  const seen = new Set<string>();
  const add = (file: string, source: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    out.push({ file, source });
  };
  for (const dir of configDirs) add(join(dir, "opencode", "service.json"), "local-config");
  for (const dir of stateDirs) add(join(dir, "opencode", "service.json"), "local-state");
  return out;
}

function readLocalService(): LocalService | null {
  for (const { file, source } of localServiceFiles()) {
    try {
      const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const j = JSON.parse(raw);
      const password = typeof j?.password === "string" ? j.password : "";
      let baseUrl = "";
      if (typeof j?.url === "string" && j.url.trim()) baseUrl = normalizeBaseUrl(j.url);
      if (!baseUrl && Number(j?.port) > 0) {
        const host = typeof j?.hostname === "string" && j.hostname.trim() ? j.hostname.trim() : "127.0.0.1";
        baseUrl = normalizeBaseUrl(`http://${host}:${Number(j.port)}`);
      }
      if (baseUrl && password) {
        return { baseUrl, password, source, pid: Number(j?.pid) || 0 };
      }
    } catch {
      /* 文件不存在或不是有效 JSON：试下一个 */
    }
  }
  return null;
}

/** 合并配置 / 环境变量 / 本机 service.json，得到实际要连的 HTTP 服务。 */
export function resolveOpenCodeServer(cfg: OpenCodeConfig): {
  server: OpenCodeServer | null;
  local: LocalService | null;
  configured: boolean;
  error?: string;
} {
  const local = readLocalService();
  const envUrl = normalizeBaseUrl(process.env.OPENCODE_SERVER_URL || "");
  const configuredUrl = normalizeBaseUrl(cfg.server_url) || envUrl;
  const configured = !!configuredUrl;
  const baseUrl = configuredUrl || local?.baseUrl || "";
  let password = cfg.password || process.env.OPENCODE_SERVER_PASSWORD || "";
  if (!password && local) {
    const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(baseUrl);
    if (!configured || baseUrl === local.baseUrl || isLoopback) password = local.password;
  }
  if (!baseUrl) return { server: null, local, configured, error: "没有发现 OpenCode HTTP 服务：请启动 OpenCode，或在设置里填 server_url 与 password" };
  return {
    server: {
      baseUrl,
      username: cfg.username || OPENCODE_DEFAULTS.username,
      password,
      source: configured ? (cfg.server_url ? "config" : "env") : local?.source || "local",
    },
    local,
    configured,
  };
}

function authHeader(server: OpenCodeServer): Record<string, string> {
  if (!server.password) return {};
  return { Authorization: "Basic " + Buffer.from(`${server.username}:${server.password}`).toString("base64") };
}

function errorMessage(error: any, fallback: string): string {
  if (!error) return fallback;
  if (typeof error === "string") return error;
  if (typeof error.message === "string" && error.message) return error.message;
  if (typeof error.data?.message === "string") return error.data.message;
  try {
    return JSON.stringify(error).slice(0, 400);
  } catch {
    return fallback;
  }
}

function detailOf(body: any, text: string): string {
  if (body && typeof body === "object") {
    const m = body.message ?? body.error?.message ?? body.error ?? body.detail;
    if (typeof m === "string" && m) return m;
    if (Array.isArray(body.detail)) return body.detail.map((x: any) => x?.msg ?? JSON.stringify(x)).join("; ").slice(0, 400);
    try { return JSON.stringify(body).slice(0, 400); } catch { /* ignore */ }
  }
  return String(text ?? "").trim().slice(0, 400);
}

async function httpJson(
  server: OpenCodeServer,
  path: string,
  options: { method?: string; body?: any; timeoutMs?: number } = {},
): Promise<any> {
  const method = options.method || "GET";
  const headers: Record<string, string> = { ...authHeader(server), Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(server.baseUrl + path, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(Math.max(1000, options.timeoutMs ?? 15000)),
    });
  } catch (error: any) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw error;
    throw Error(`连不上 OpenCode HTTP 服务 ${server.baseUrl}：${error?.cause?.message || error?.message || error}`);
  }
  const text = await response.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok) {
    if (response.status === 401) throw Error("OpenCode HTTP 认证失败（401）：请检查 password / username");
    throw Error(`OpenCode HTTP ${response.status} ${method} ${path}：${detailOf(body, text) || response.statusText}`);
  }
  return body;
}

export function parseModelRef(raw: string): { id: string; providerID: string; variant?: string } | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  const hash = value.indexOf("#");
  const main = hash >= 0 ? value.slice(0, hash) : value;
  const variant = hash >= 0 ? value.slice(hash + 1).trim() : "";
  const slash = main.indexOf("/");
  if (slash <= 0 || slash === main.length - 1) return null;
  return {
    providerID: main.slice(0, slash).trim(),
    id: main.slice(slash + 1).trim(),
    ...(variant ? { variant } : {}),
  };
}

/* ============================ HTTP 执行 ============================ */

export type OpenCodeResult = {
  ok: boolean;
  text?: string;
  reasoning?: string;
  session_id?: string;
  seconds: number;
  mode?: "http" | "cli" | "none";
  server_url?: string;
  timedOut?: boolean;
  exitCode?: number | null;
  steps?: number;
  tools?: number;
  cost?: number;
  tokens?: any;
  model?: any;
  stderr?: string;
  error?: string;
};

async function interruptSession(server: OpenCodeServer, sessionId: string): Promise<void> {
  try {
    await httpJson(server, `/api/session/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST", timeoutMs: 5000 });
  } catch {
    /* 中断是尽力而为 */
  }
}

async function waitSession(server: OpenCodeServer, sessionId: string, timeoutMs: number): Promise<void> {
  const response = await fetch(server.baseUrl + `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, {
    method: "POST",
    headers: { ...authHeader(server), Accept: "application/json" },
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  if (!response.ok && response.status !== 204 && response.status !== 200) {
    const text = await response.text().catch(() => "");
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    throw Error(`等待 OpenCode 会话结束失败（HTTP ${response.status}）：${detailOf(body, text) || response.statusText}`);
  }
}

function joinText(parts: string[]): string {
  let out = "";
  for (const raw of parts) {
    if (!raw) continue;
    if (!out) out = raw;
    else if (out.endsWith("\n") || raw.startsWith("\n")) out += raw;
    else out += "\n" + raw;
  }
  return out.trim();
}

async function runHttp(
  cfg: OpenCodeConfig,
  server: OpenCodeServer,
  prompt: string,
  opts: { cwd?: string; sessionId?: string; model?: string; agent?: string; timeoutSeconds?: number; autoApprove?: boolean },
  t0: number,
): Promise<OpenCodeResult> {
  const secs = () => Math.round((Date.now() - t0) / 100) / 10;
  const timeout = Math.max(5, Math.floor(Number(opts.timeoutSeconds) || cfg.timeout_seconds || 300));
  const deadline = t0 + timeout * 1000;
  const remaining = () => Math.max(1000, deadline - Date.now());
  const cwd = (opts.cwd || cfg.default_cwd || "").trim();
  const modelRaw = (opts.model || cfg.model || "").trim();
  const model = parseModelRef(modelRaw);
  if (modelRaw && !model) throw Error(`模型格式应为 provider/model（可带 #variant），当前是：${modelRaw}`);
  const agent = (opts.agent || cfg.agent || "").trim();
  const auto = opts.autoApprove ?? cfg.auto_approve;

  let sessionId = (opts.sessionId || "").trim();
  if (!sessionId) {
    const body: Record<string, any> = { title: "WhaleLife" };
    if (agent) body.agent = agent;
    if (model) body.model = model;
    if (cwd) body.location = { directory: cwd };
    if (auto) body.permissions = [{ action: "*", resource: "*", effect: "allow" }];
    const created = await httpJson(server, "/api/session", { method: "POST", body, timeoutMs: Math.min(15000, remaining()) });
    sessionId = String(created?.data?.id || "");
    if (!sessionId) throw Error("创建 OpenCode 会话失败：响应缺少 data.id");
  } else {
    // 续聊已有会话：按需切换 model / agent（对应 OpenCode 的 session/model、session/agent 接口）
    if (model) {
      await httpJson(server, `/api/session/${encodeURIComponent(sessionId)}/model`, { method: "POST", body: { model }, timeoutMs: Math.min(15000, remaining()) });
    }
    if (agent) {
      await httpJson(server, `/api/session/${encodeURIComponent(sessionId)}/agent`, { method: "POST", body: { agent }, timeoutMs: Math.min(15000, remaining()) });
    }
  }

  const promptTime = Date.now();
  const sent = await httpJson(server, `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
    method: "POST",
    body: { text: prompt },
    timeoutMs: Math.min(20000, remaining()),
  });
  const promptId = typeof sent?.data?.id === "string" ? sent.data.id : "";

  try {
    await waitSession(server, sessionId, remaining());
  } catch (error: any) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      await interruptSession(server, sessionId);
      return {
        ok: false,
        session_id: sessionId,
        seconds: secs(),
        timedOut: true,
        mode: "http",
        server_url: server.baseUrl,
        error: `等满 ${timeout} 秒还没回来，已中断 OpenCode 会话`,
      };
    }
    throw error;
  }

  const listed = await httpJson(server, `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=100`, {
    timeoutMs: 15000,
  });
  const rows: any[] = Array.isArray(listed?.data) ? listed.data : [];
  // desc 顺序：最新在前。找到本次 user 消息；它之前（更新的）就是本轮产生的 idle/assistant 记录。
  let cutoff = promptId ? rows.findIndex((m) => m?.type === "user" && m.id === promptId) : -1;
  if (cutoff < 0) cutoff = rows.findIndex((m) => m?.type === "user" && Number(m?.time?.created ?? 0) >= promptTime);
  const fresh = cutoff >= 0 ? rows.slice(0, cutoff) : rows.filter((m) => Number(m?.time?.created ?? 0) >= promptTime);
  const idle = fresh.find((m) => m?.type === "idle");
  const assistants = fresh.filter((m) => m?.type === "assistant").reverse(); // 时间正序
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const errors: string[] = [];
  let tools = 0;
  let cost = 0;
  let tokens: any = undefined;
  let lastModel: any = undefined;
  for (const message of assistants) {
    if (message.error) errors.push(errorMessage(message.error, "模型返回错误"));
    if (message.model) lastModel = message.model;
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part?.type === "text" && typeof part.text === "string") textParts.push(part.text);
      else if (part?.type === "reasoning" && typeof part.text === "string") reasoningParts.push(part.text);
      else if (part?.type === "tool") tools++;
    }
    if (typeof message.cost === "number") cost += message.cost;
    if (message.tokens) tokens = message.tokens;
  }
  const outcome = typeof idle?.outcome === "string" ? idle.outcome : "";
  const ok = !errors.length && (!outcome || outcome === "succeeded");
  const text = joinText(textParts);
  // 不把 OpenCode 的内部思考文本回传给 WL 的工具结果（CLI 模式默认也不带）。
  void reasoningParts;
  return {
    ok,
    ...(text ? { text } : {}),
    session_id: sessionId,
    seconds: secs(),
    mode: "http",
    server_url: server.baseUrl,
    steps: assistants.length || undefined,
    ...(tools ? { tools } : {}),
    ...(cost ? { cost } : {}),
    ...(tokens ? { tokens } : {}),
    ...(lastModel ? { model: lastModel } : {}),
    ...(ok ? {} : { error: errors.join("；") || `OpenCode 会话结束状态：${outcome || "未知"}` }),
  };
}

/* ============================ CLI 发现与回退 ============================ */

function cmpVer(a: string, b: string): number {
  const pa = a.split(/[.\-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.\-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function versionDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d+\.\d+/.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => cmpVer(b, a));
  } catch {
    return [];
  }
}

/** Desktop CLI 更新缓存：<base>/rune-opencode.../cli/<version>/opencode-cli(.exe)。 */
function desktopCliCache(base: string, binary: string): string[] {
  const out: string[] = [];
  let apps: string[] = [];
  try {
    apps = readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^(rune-)?opencode/i.test(e.name))
      .map((e) => e.name);
  } catch {
    return out;
  }
  for (const app of apps) {
    const cliRoot = join(base, app, "cli");
    for (const version of versionDirs(cliRoot)) {
      out.push(join(cliRoot, version, binary));
      out.push(join(cliRoot, version, "bin", binary));
    }
  }
  return out;
}

/** 查 OpenCode CLI（仅 HTTP 失败回退时用）：先配置，再 PATH，再 Desktop 安装目录与缓存，最后常见目录。 */
export function findOpenCodeCli(cfg: OpenCodeConfig): { path: string; from: string } | null {
  const configured = cfg.cli_path.trim();
  if (configured && existsSync(configured)) return { path: configured, from: "config" };
  const envCli = (process.env.OPENCODE_CLI_PATH || "").trim();
  if (envCli && existsSync(envCli)) return { path: envCli, from: "env" };
  const onPath = findExecutable(["opencode-cli", "opencode"]);
  if (onPath) return { path: onPath, from: "path" };

  const binary = IS_WINDOWS ? "opencode-cli.exe" : "opencode-cli";
  const candidates: string[] = [];
  if (IS_WINDOWS) {
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const roaming = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    candidates.push(join(local, "Programs", "ai.opencode.desktop", "opencode-cli.exe"));
    candidates.push(join(local, "Programs", "opencode", "opencode-cli.exe"));
    candidates.push(join(local, "Programs", "OpenCode", "opencode-cli.exe"));
    candidates.push(...desktopCliCache(roaming, binary));
    candidates.push(...desktopCliCache(local, binary));
    candidates.push(join(homedir(), ".opencode", "bin", "opencode.exe"));
    candidates.push(join(homedir(), ".local", "bin", "opencode.exe"));
  } else if (IS_MAC) {
    candidates.push("/Applications/OpenCode.app/Contents/MacOS/opencode-cli");
    candidates.push("/Applications/ai.opencode.desktop.app/Contents/MacOS/opencode-cli");
    candidates.push(join(homedir(), "Applications", "OpenCode.app", "Contents", "MacOS", "opencode-cli"));
    candidates.push(...desktopCliCache(join(homedir(), "Library", "Application Support"), binary));
    candidates.push("/opt/homebrew/bin/opencode");
    candidates.push("/usr/local/bin/opencode");
    candidates.push(join(homedir(), ".local", "bin", "opencode"));
    candidates.push(join(homedir(), ".opencode", "bin", "opencode"));
  } else {
    candidates.push(join(homedir(), ".local", "bin", "opencode"));
    candidates.push(join(homedir(), ".opencode", "bin", "opencode"));
    candidates.push("/usr/local/bin/opencode");
    candidates.push("/usr/bin/opencode");
    candidates.push("/opt/opencode/bin/opencode");
    candidates.push("/opt/OpenCode/opencode-cli");
    candidates.push(...desktopCliCache(dataHome(), binary));
    candidates.push(...desktopCliCache(cacheHome(), binary));
    candidates.push(...desktopCliCache(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), binary));
  }
  for (const candidate of candidates) {
    if (candidate && executableFile(candidate)) return { path: candidate, from: "desktop" };
  }
  return null;
}

function opencodeCliVersion(cli: string): string {
  try {
    const r = spawnSync(cli, ["--version"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: IS_WINDOWS,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    const m = out.match(/\d+\.\d+\.\d+[-\w.]*/);
    return m ? m[0] : out.split(/\r?\n/).filter((l) => l.trim()).pop()?.slice(0, 60) ?? "";
  } catch {
    return "";
  }
}

function errorText(err: any): string {
  if (!err) return "未知错误";
  if (typeof err === "string") return err;
  if (typeof err.message === "string") return err.message;
  if (typeof err.data?.message === "string") return err.data.message;
  if (typeof err.error?.message === "string") return err.error.message;
  try {
    return JSON.stringify(err).slice(0, 300);
  } catch {
    return String(err).slice(0, 300);
  }
}

function runCli(
  cfg: OpenCodeConfig,
  cli: string,
  prompt: string,
  opts: { cwd?: string; sessionId?: string; model?: string; agent?: string; timeoutSeconds?: number; autoApprove?: boolean; standalone?: boolean },
): Promise<OpenCodeResult> {
  return new Promise(async (resolve) => {
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 100) / 10;
    const timeout = Math.max(5, Math.floor(Number(opts.timeoutSeconds) || cfg.timeout_seconds || 300));
    const cwd = (opts.cwd || cfg.default_cwd || "").trim();
    if (cwd) {
      try { await mkdir(cwd, { recursive: true }); } catch { /* 建不了交给 spawn 报错 */ }
    }
    const args = ["run", "--format", "json"];
    const sessionId = (opts.sessionId || "").trim();
    if (sessionId) args.push("--session", sessionId);
    const model = (opts.model || cfg.model || "").trim();
    if (model) args.push("--model", model);
    const agent = (opts.agent || cfg.agent || "").trim();
    if (agent) args.push("--agent", agent);
    const auto = opts.autoApprove ?? cfg.auto_approve;
    if (auto) args.push("--auto");
    const standalone = opts.standalone ?? cfg.standalone;
    if (standalone) args.push("--standalone");

    let child: any;
    try {
      child = spawn(cli, args, {
        cwd: cwd || undefined,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: IS_WINDOWS,
        detached: !IS_WINDOWS,
      });
    } catch (e: any) {
      resolve({ ok: false, seconds: secs(), mode: "cli", error: `起不来 opencode：${e?.message ?? String(e)}` });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    child.stdin.on("error", () => { /* 子进程先退：EPIPE，结果看 close */ });
    child.stdin.end(prompt, "utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (!(child.pid && killTree(child.pid, { force: true }))) child.kill();
      } catch { try { child.kill(); } catch { /* 已退出 */ } }
    }, timeout * 1000);

    const finish = (code: number | null, spawnError?: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let text = "";
      let reasoning = "";
      let sessionID = "";
      let steps = 0;
      let tools = 0;
      let cost = 0;
      let tokens: any = undefined;
      const errors: string[] = [];
      let events = 0;
      for (const line of stdout.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.startsWith("{")) continue;
        let ev: any;
        try { ev = JSON.parse(s); } catch { continue; }
        events++;
        if (typeof ev.sessionID === "string" && ev.sessionID) sessionID = ev.sessionID;
        else if (typeof ev.part?.sessionID === "string" && ev.part.sessionID) sessionID = ev.part.sessionID;
        if (ev.type === "text" && typeof ev.part?.text === "string") text += ev.part.text;
        else if (ev.type === "reasoning" && typeof ev.part?.text === "string") reasoning += ev.part.text;
        else if (ev.type === "tool_use") tools++;
        else if (ev.type === "step_finish") {
          steps++;
          if (typeof ev.part?.cost === "number") cost += ev.part.cost;
          if (ev.part?.tokens) tokens = ev.part.tokens;
        } else if (ev.type === "error") {
          errors.push(errorText(ev.error));
        }
      }
      const trimmedErr = stderr.trim();
      const error = spawnError
        ? String(spawnError?.message ?? spawnError)
        : timedOut
          ? `等满 ${timeout} 秒还没回来，已杀进程`
          : code !== 0 || errors.length
            ? errors.join("；") || (trimmedErr.split(/\r?\n/).filter((l) => l.trim()).pop() ?? `退出码 ${code}`).slice(0, 500)
            : undefined;
      const ok = !spawnError && !timedOut && code === 0 && errors.length === 0;
      resolve({
        ok,
        ...( (events ? text : stdout).trim() ? { text: (events ? text : stdout).trim() } : {}),
        ...(reasoning.trim() ? { reasoning: reasoning.trim() } : {}),
        ...(sessionID ? { session_id: sessionID } : {}),
        ...(steps ? { steps } : {}),
        ...(tools ? { tools } : {}),
        ...(cost ? { cost } : {}),
        ...(tokens ? { tokens } : {}),
        seconds: secs(),
        mode: "cli",
        timedOut: timedOut || undefined,
        exitCode: code ?? null,
        ...(trimmedErr ? { stderr: trimmedErr.slice(0, 1000) } : {}),
        ...(ok ? {} : { error: error || "未知错误" }),
      });
    };

    child.on("error", (e: any) => finish(null, e));
    child.on("close", (code: number | null) => finish(code));
  });
}

/* ============================ 状态与入口 ============================ */

export type OpenCodeStatus = {
  ok: boolean;
  mode: "http" | "cli" | "none";
  platform: string;
  version: string;
  server?: {
    url: string;
    source: string;
    ok: boolean;
    password_set?: boolean;
    info?: any;
    error?: string;
  };
  cli?: { path: string; from: string; version: string } | null;
  config: OpenCodeConfig;
  error?: string;
};

export type OpenCodeCatalog = {
  ok: boolean;
  server_url?: string;
  models: Array<{ value: string; label: string; providerID: string; id: string }>;
  agents: Array<{ id: string; name: string; mode?: string }>;
  error?: string;
};

/** 读取 OpenCode 的模型与 agent 目录，供设置页下拉菜单使用。 */
export async function opencodeCatalog(cfg: OpenCodeConfig): Promise<OpenCodeCatalog> {
  const resolved = resolveOpenCodeServer(cfg);
  if (!resolved.server) return { ok: false, models: [], agents: [], error: resolved.error };
  const server = resolved.server;
  try {
    const [modelBody, agentBody] = await Promise.all([
      httpJson(server, "/api/model", { timeoutMs: 5000 }),
      httpJson(server, "/api/agent", { timeoutMs: 5000 }),
    ]);
    const seen = new Set<string>();
    const models: OpenCodeCatalog["models"] = [];
    for (const m of Array.isArray(modelBody?.data) ? modelBody.data : []) {
      if (!m || typeof m !== "object") continue;
      if (m.type && m.type !== "chat") continue;
      const providerID = String(m.providerID || "").trim();
      const id = String(m.id ?? m.modelID ?? "").trim();
      if (!providerID || !id) continue;
      const value = `${providerID}/${id}`;
      if (seen.has(value)) continue;
      seen.add(value);
      models.push({
        value,
        label: `${String(m.name || m.modelID || id)}（${value}）`,
        providerID,
        id,
      });
    }
    models.sort((a, b) => a.providerID.localeCompare(b.providerID) || a.label.localeCompare(b.label));
    const agents: OpenCodeCatalog["agents"] = [];
    for (const a of Array.isArray(agentBody?.data) ? agentBody.data : []) {
      if (!a || typeof a !== "object" || a.hidden === true) continue;
      const id = String(a.id || "").trim();
      if (!id) continue;
      agents.push({ id, name: String(a.name || id), ...(typeof a.mode === "string" ? { mode: a.mode } : {}) });
    }
    return { ok: true, server_url: server.baseUrl, models, agents };
  } catch (error: any) {
    return { ok: false, server_url: server.baseUrl, models: [], agents: [], error: error?.message ?? String(error) };
  }
}

export async function opencodeStatus(cfg: OpenCodeConfig): Promise<OpenCodeStatus> {
  const resolved = resolveOpenCodeServer(cfg);
  let server: OpenCodeStatus["server"];
  let version = "";
  if (resolved.server) {
    const s = resolved.server;
    try {
      const info = await httpJson(s, "/api/info", { timeoutMs: 3000 });
      version = String(info?.version || "");
      server = {
        url: s.baseUrl,
        source: s.source,
        ok: true,
        password_set: !!s.password,
        info: { version: info?.version, pid: info?.pid, hostname: info?.hostname, urls: info?.urls },
      };
    } catch (error: any) {
      server = {
        url: s.baseUrl,
        source: s.source,
        ok: false,
        password_set: !!s.password,
        error: error?.message ?? String(error),
      };
    }
  }
  const foundCli = findOpenCodeCli(cfg);
  const cli = foundCli ? { path: foundCli.path, from: foundCli.from, version: opencodeCliVersion(foundCli.path) } : null;
  const httpOk = !!server?.ok;
  // 只有在没有显式 server_url 时，CLI 才是 HTTP 的自动回退
  const cliUsable = !!(cfg.fallback_cli && cli && !resolved.configured && !httpOk);
  const ok = httpOk || cliUsable || !!(cfg.fallback_cli && cli && !resolved.configured && !resolved.server);
  const mode: OpenCodeStatus["mode"] = httpOk ? "http" : cliUsable || (!resolved.server && cfg.fallback_cli && cli) ? "cli" : "none";
  return {
    ok,
    mode,
    platform: process.platform,
    version: version || cli?.version || "",
    ...(server ? { server } : {}),
    cli,
    config: cfg,
    ...(ok ? {} : {
      error:
        server?.error ||
        resolved.error ||
        "OpenCode 不可用：请配置 server_url 和 password（或在本机启动 OpenCode 并确保 service.json 可读）",
    }),
  };
}

/** 执行一句 OpenCode 任务：优先 HTTP API；未显式配置 server_url 且 HTTP 不可用时可按配置回退本机 CLI。 */
export async function opencodeRun(
  cfg: OpenCodeConfig,
  prompt: string,
  opts: {
    cwd?: string;
    sessionId?: string;
    model?: string;
    agent?: string;
    timeoutSeconds?: number;
    autoApprove?: boolean;
    standalone?: boolean;
  } = {},
): Promise<OpenCodeResult> {
  const t0 = Date.now();
  const secs = () => Math.round((Date.now() - t0) / 100) / 10;
  const resolved = resolveOpenCodeServer(cfg);
  let httpError = "";
  if (resolved.server) {
    try {
      return await runHttp(cfg, resolved.server, prompt, opts, t0);
    } catch (error: any) {
      httpError = error?.message ?? String(error);
      if (resolved.configured) {
        // 显式配置了局域网/指定 server_url：不悄悄改到本机 CLI 执行
        return { ok: false, seconds: secs(), mode: "http", server_url: resolved.server.baseUrl, error: httpError };
      }
    }
  }
  if (cfg.fallback_cli && !resolved.configured) {
    const found = findOpenCodeCli(cfg);
    if (found) {
      const r = await runCli(cfg, found.path, prompt, opts);
      if (httpError) r.stderr = [r.stderr, `HTTP 回退原因：${httpError}`].filter(Boolean).join("\n").slice(0, 1000);
      return r;
    }
  }
  return {
    ok: false,
    seconds: secs(),
    mode: resolved.server ? "http" : "none",
    ...(resolved.server ? { server_url: resolved.server.baseUrl } : {}),
    error: httpError || resolved.error || "OpenCode 不可用：请配置 server_url 和 password，或在本机启动 OpenCode",
  };
}
