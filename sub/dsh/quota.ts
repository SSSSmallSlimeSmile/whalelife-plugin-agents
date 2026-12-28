/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! DSH 的账户余额：读 ~/.dsh/.credentials.yaml 里 deepseek-account 的授权 token，
 *  打 platform.deepseek.com 的 get_user_summary，把 CNY 钱包的余额和累计花费写成额度快照。
 *  纯展示件：读不到、网不通、字段变了都只返回 null，不影响派活。
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeQuota } from "../../shared/quota.ts";
import type { Quota } from "../../shared/quota.ts";

const URL_SUMMARY = "https://platform.deepseek.com/api/v0/users/get_user_summary";
/** 最多 60 秒查一次——总览页会频繁读 status，别每次都打网络。 */
const TTL_MS = 60_000;
let lastAt = 0;

function credentialPath(): string {
  return join(homedir(), ".dsh", ".credentials.yaml");
}

/** 从凭据文件里抠出 deepseek-account-platform/default 那条的 token。 */
async function readToken(): Promise<string | null> {
  try {
    const text = await readFile(credentialPath(), "utf8");
    const m = /deepseek-account-platform\/default:[\s\S]*?token:\s*(\S+)/.exec(text);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** 从 wallet 数组里取某币种的数值（balance / amount 两种字段名都认）。 */
function pick(list: any, currency: string, field: string): number | null {
  if (!Array.isArray(list)) return null;
  const hit = list.find((x: any) => x && x.currency === currency);
  const n = Number(hit?.[field]);
  return hit && Number.isFinite(n) ? n : null;
}

/** 查一次余额，成功就写 data/quota.json。返回快照或 null。 */
export async function fetchDshQuota(dataDir: string): Promise<Quota | null> {
  const token = await readToken();
  if (!token) return null;
  let body: any = null;
  try {
    const r = await fetch(URL_SUMMARY, {
      headers: { "x-dsh-auth-token": token, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    body = await r.json();
  } catch {
    return null;
  }
  const biz = body?.data?.biz_data ?? body?.biz_data ?? body?.data ?? null;
  if (!biz || typeof biz !== "object") return null;

  // 优先人民币（本机充值就是 CNY），没有就看美元。
  let unit = "CNY";
  let amount = pick(biz.normal_wallets, "CNY", "balance");
  let total = pick(biz.total_costs, "CNY", "amount");
  if (amount === null) {
    unit = "USD";
    amount = pick(biz.normal_wallets, "USD", "balance");
    total = pick(biz.total_costs, "USD", "amount");
  }
  if (amount === null) return null;

  const q: Quota = { at: Date.now(), kind: "balance", unit, amount, total };
  await writeQuota(dataDir, q);
  lastAt = q.at;
  return q;
}

/** 60 秒内查过就不重复打网络；返回是否刷新成功。 */
export async function refreshDshQuota(dataDir: string): Promise<boolean> {
  if (Date.now() - lastAt < TTL_MS) return false;
  return (await fetchDshQuota(dataDir)) !== null;
}
