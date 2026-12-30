/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type WakeOptions = { source: string; id?: string; profile?: string; port?: number; password?: string };
type WakeResult = { ok: true; accepted?: boolean } | { ok: false; error: string };

/** 本实例宿主目录：从本文件往上找第一个带 config/config.json 的目录。
 *  子插件（plugins/agents/sub/<名>/shared）和独立安装（plugins/<名>/shared）层数不同，
 *  写死「上三级」会在搬目录之后认不出端口，通知就悄声丢了。 */
function findHostRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "config", "config.json"))) return dir;
    const up = resolve(dir, "..");
    if (up === dir) break;
    dir = up;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}
const HOST_ROOT = findHostRoot();

/** 读本实例宿主 config/config.json 里的 web.port / password；读不到就 null，**不猜端口**。 */
export function hostWeb(): { port: number; password: string } | null {
  try {
    const raw = readFileSync(join(HOST_ROOT, "config", "config.json"), "utf8").replace(/^\uFEFF/, "");
    const c = JSON.parse(raw);
    const port = Number(c?.web?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, password: String(c?.web?.password ?? "") };
  } catch {
    return null;
  }
}

/** 登录和投递共用一个超时。只投一次，由调用方按运行记录记日志。 */
export async function wakeNotify(options: WakeOptions): Promise<WakeResult> {
  let stage = "登录";
  try {
    const { source, id = randomUUID(), profile = "receipt", port, password = "" } = options;
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      throw new Error("认不出本实例的宿主端口");
    }
    const base = `http://127.0.0.1:${port}`;
    const signal = AbortSignal.timeout(3500);
    const post = (path: string, body: object, cookie?: string) => fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });

    const login = await post("/api/login", { password });
    await login.body?.cancel();
    if (!login.ok) throw new Error(`HTTP ${login.status}`);
    const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
    if (!cookie) throw new Error("缺少登录 Cookie");

    stage = "唤醒";
    const response = await post("/plugins/selfcare/wake/fire", { source, id, profile }, cookie);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const result = await response.json();
    if (result?.ok !== true) throw new Error("宿主未确认唤醒请求");
    return { ok: true, accepted: result.accepted };
  } catch (error) {
    return { ok: false, error: `${stage}失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 宿主端口：配置里写了就用，其次环境变量（用户显式指定），再读本实例宿主自己的 config/config.json。
 * 都拿不到就返回 null —— 调用方应当**跳过通知**，不往默认端口猜，免得打到另一个实例上。
 */
export function wakePort(cfg?: any): number | null {
  const fromCfg = Number(cfg?.wake_port);
  if (Number.isInteger(fromCfg) && fromCfg >= 1 && fromCfg <= 65535) return fromCfg;
  const fromEnv = Number(process.env.WHALE_UPSTREAM_PORT);
  if (Number.isInteger(fromEnv) && fromEnv >= 1 && fromEnv <= 65535) return fromEnv;
  return hostWeb()?.port ?? null;
}

/** 收尾唤醒的总开关；没写这一项就当作开着（老配置不该因为缺字段而闭嘴）。 */
export function shouldNotifyWake(cfg: any): boolean {
  return cfg?.notify_wake !== false;
}
