/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! 额度快照：各无头子插件把「最近一次查到的额度 / 积分」写到自己 data/quota.json，
 *  总览页读它显示。只是展示用的缓存——写不上、读不到都不能影响子插件本身的活。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** codex：5 小时 / 7 天两个窗口的 used_percent 与重置时间（来源：rollout 里最后一个 token_count）。 */
export type RateLimitWindow = { usedPercent?: number; windowMinutes?: number; resetsAt?: number };
export type Quota =
  | {
      at: number;
      kind: "rate_limits";
      plan?: string | null;
      primary?: RateLimitWindow | null;
      secondary?: RateLimitWindow | null;
      credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
    }
  | { at: number; kind: "wallet"; unit?: string | null; available?: number | null; total?: number | null; used?: number | null }
  | { at: number; kind: "credits"; total?: number | null; account?: string | null; label?: string | null }
  /** 余额类（金额）：amount 是当前余额，total 是累计花费；单位 CNY / USD。 */
  | { at: number; kind: "balance"; unit?: string | null; amount?: number | null; total?: number | null; note?: string | null }
  /** 本地用量（没有远程余额可查的那家，比如 OpenCode）：prompts 是提问次数，tokens 是输入+输出。 */
  | { at: number; kind: "usage"; prompts?: number | null; tokens?: number | null; cost?: number | null; note?: string | null }
  | {
      at: number;
      kind: "buckets";
      items?: { name?: string | null; remainingPercent?: number | null }[] | null;
      note?: string | null;
    };

/** 写 data/quota.json（先写临时文件再改名；任何失败都吞掉——这是展示件）。 */
export async function writeQuota(dataDir: string, quota: Quota): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true });
    const file = join(dataDir, "quota.json");
    const tmp = file + ".tmp";
    await writeFile(tmp, JSON.stringify(quota, null, 2), "utf8");
    await rename(tmp, file);
  } catch {
    /* 只影响总览页那一行 */
  }
}

/** 读 data/quota.json；没有、坏了、形状不对都回 null。 */
export async function readQuota(dataDir: string): Promise<Quota | null> {
  try {
    const q = JSON.parse(await readFile(join(dataDir, "quota.json"), "utf8"));
    if (!q || typeof q !== "object" || typeof q.at !== "number" || typeof q.kind !== "string") return null;
    return q as Quota;
  } catch {
    return null;
  }
}

/** 大数字收成「974.3万」这种；小数字原样。 */
function compact(n: number): string {
  if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, "") + "亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, "") + "万";
  return String(n);
}

/** 一行字的额度摘要（总览页用）；没数据回 null。 */
export function formatQuota(q: Quota | null): string | null {
  if (!q) return null;
  if (q.kind === "rate_limits") {
    const w = (x: RateLimitWindow | null | undefined, name: string) =>
      x && typeof x.usedPercent === "number" ? `${name} 剩 ${Math.round(100 - x.usedPercent)}%` : "";
    const parts = [w(q.primary, "5h"), w(q.secondary, "7d")].filter(Boolean);
    if (!parts.length) return null;
    const plan = q.plan ? ` · ${q.plan}` : "";
    return `额度 ${parts.join(" · ")}${plan}`;
  }
  if (q.kind === "wallet") {
    const av = q.available;
    const total = q.total;
    if (av === undefined || av === null) return null;
    const unit = q.unit === "tokens" ? " tokens" : "";
    return `额度 剩 ${compact(av)}${total !== undefined && total !== null ? ` / 共 ${compact(total)}` : ""}${unit}`;
  }
  if (q.kind === "buckets") {
    const parts = (q.items ?? [])
      .filter((i) => i && typeof i.remainingPercent === "number")
      .map((i) => `${i.name ? `${i.name}剩 ` : "剩 "}${Math.round(i.remainingPercent as number)}%`);
    if (!parts.length) return null;
    return `额度 ${parts.join(" · ")}${q.note ? ` · ${q.note}` : ""}`;
  }
  if (q.kind === "usage") {
    const parts: string[] = [];
    if (typeof q.prompts === "number") parts.push(`${q.prompts} 次`);
    if (typeof q.tokens === "number" && q.tokens > 0) parts.push(`${compact(q.tokens)} tokens`);
    if (typeof q.cost === "number" && q.cost > 0) parts.push(`¥${q.cost.toFixed(2)}`);
    if (!parts.length) return null;
    return `用量 ${parts.join(" · ")}${q.note ? ` · ${q.note}` : ""}`;
  }
  if (q.kind === "balance") {
    if (typeof q.amount !== "number") return null;
    const sym = q.unit === "CNY" ? "¥" : q.unit === "USD" ? "$" : "";
    const cash = (n: number) => n.toFixed(2);
    const spent = typeof q.total === "number" ? ` · 累计 ${sym}${cash(q.total)}` : "";
    return `余额 ${sym}${cash(q.amount)}${spent}${q.note ? ` · ${q.note}` : ""}`;
  }
  if (q.kind === "credits") {
    if (q.total === undefined || q.total === null) return null;
    return `积分 ${q.total}`;
  }
  return null;
}
