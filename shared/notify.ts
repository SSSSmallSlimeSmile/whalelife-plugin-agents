/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from "node:crypto";

type WakeOptions = { source: string; id?: string; profile?: string; port?: number };
type WakeResult = { ok: true; accepted?: boolean } | { ok: false; error: string };

/** 登录和投递共用一个超时。只投一次，由调用方按运行记录记日志。 */
export async function wakeNotify(options: WakeOptions): Promise<WakeResult> {
  let stage = "登录";
  try {
    const { source, id = randomUUID(), profile = "receipt", port = 9270 } = options;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("宿主端口无效");
    const base = `http://127.0.0.1:${port}`;
    const signal = AbortSignal.timeout(3500);
    const post = (path: string, body: object, cookie?: string) => fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });

    const login = await post("/api/login", { password: "" });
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

/** 宿主端口：配置里写了就用，其次环境变量，最后 9270（本机默认）。 */
export function wakePort(cfg?: any): number {
  const fromCfg = Number(cfg?.wake_port);
  if (Number.isInteger(fromCfg) && fromCfg >= 1 && fromCfg <= 65535) return fromCfg;
  const fromEnv = Number(process.env.WHALE_UPSTREAM_PORT);
  if (Number.isInteger(fromEnv) && fromEnv >= 1 && fromEnv <= 65535) return fromEnv;
  return 9270;
}

/** 收尾唤醒的总开关；没写这一项就当作开着（老配置不该因为缺字段而闭嘴）。 */
export function shouldNotifyWake(cfg: any): boolean {
  return cfg?.notify_wake !== false;
}
