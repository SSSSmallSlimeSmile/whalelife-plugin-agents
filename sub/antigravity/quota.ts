/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! Antigravity 额度：读 daemon 的 hub_<port>.json 拿 httpPort + csrfToken，
 *  再 POST 本地 LanguageServerService 的 RetrieveUserQuotaSummary / GetUserStatus。
 *  只在本机 IDE 活着、已登录时才有数；读不到就什么都不写（展示件，不影响派活）。
 *  注意：daemon 目录里会堆一堆早就死掉的 hub_<port>.json，所以按改动时间从新到旧试，
 *  哪个端口真答话才用哪个——别拿第一个文件名就当活的。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeQuota } from "../../shared/quota.ts";

const DAEMON = join(homedir(), ".gemini", "antigravity", "daemon");
const SERVICE = "/exa.language_server_pb.LanguageServerService";
/** 最多试几个 hub 文件：活的那个几乎总在最前面几个。 */
const TRY = 6;

type Hub = { httpPort: number; csrfToken: string };

/** daemon 目录下的 hub 文件，按改动时间从新到旧。 */
async function hubs(): Promise<Hub[]> {
  let names: string[] = [];
  try {
    names = (await readdir(DAEMON)).filter((f) => /^hub_\d+\.json$/.test(f));
  } catch {
    return [];
  }
  const stamped: { at: number; file: string }[] = [];
  for (const file of names) {
    try {
      const s = await stat(join(DAEMON, file));
      stamped.push({ at: s.mtimeMs, file });
    } catch {
      /* 这个不行 */
    }
  }
  stamped.sort((a, b) => b.at - a.at);
  const out: Hub[] = [];
  for (const { file } of stamped.slice(0, TRY)) {
    try {
      const j = JSON.parse(await readFile(join(DAEMON, file), "utf8"));
      if (typeof j?.httpPort === "number" && typeof j?.csrfToken === "string") {
        out.push({ httpPort: j.httpPort, csrfToken: j.csrfToken });
      }
    } catch {
      /* 这个坏了 */
    }
  }
  return out;
}

/** Connect HTTP+JSON 调一个方法；非 200、连不上都当没有。 */
async function call(hub: Hub, method: string): Promise<any> {
  try {
    const r = await fetch(`http://127.0.0.1:${hub.httpPort}${SERVICE}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": hub.csrfToken,
      },
      body: "{}",
      signal: AbortSignal.timeout(1200),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

const WINDOW: Record<string, string> = { weekly: "周", daily: "日", hourly: "时" };

/** 查一次额度，写进 data/quota.json。任何一环不通就静默返回。 */
export async function recordAntigravityQuota(dataDir: string): Promise<void> {
  for (const hub of await hubs()) {
    const summary = await call(hub, "RetrieveUserQuotaSummary");
    const items: { name: string; remainingPercent: number }[] = [];
    for (const g of summary?.response?.groups ?? []) {
      for (const b of g?.buckets ?? []) {
        if (typeof b?.remainingFraction !== "number") continue;
        items.push({ name: WINDOW[b.window] ?? "限", remainingPercent: b.remainingFraction * 100 });
      }
    }
    if (!items.length) continue; // 这个 hub 是死的或没数，试下一个
    const status = await call(hub, "GetUserStatus");
    const plan = status?.userStatus?.planStatus?.planInfo?.planName;
    await writeQuota(dataDir, { at: Date.now(), kind: "buckets", items, note: plan ?? null });
    return;
  }
}
