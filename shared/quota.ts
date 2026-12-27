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
  | { at: number; kind: "wallet"; available?: number | null; total?: number | null; used?: number | null }
  | { at: number; kind: "credits"; total?: number | null; account?: string | null; label?: string | null };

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

/** 一行字的额度摘要（总览页用）；没数据回 null。 */
export function formatQuota(q: Quota | null): string | null {
  if (!q) return null;
  if (q.kind === "rate_limits") {
    const w = (x: RateLimitWindow | null | undefined, name: string) =>
      x && typeof x.usedPercent === "number" ? `${name} ${Math.round(x.usedPercent)}%` : "";
    const parts = [w(q.primary, "5h"), w(q.secondary, "7d")].filter(Boolean);
    if (!parts.length) return null;
    const plan = q.plan ? ` · ${q.plan}` : "";
    return `额度 ${parts.join(" · ")}${plan}`;
  }
  if (q.kind === "wallet") {
    const av = q.available;
    const total = q.total;
    if (av === undefined || av === null) return null;
    return `额度 剩 ${av}${total !== undefined && total !== null ? ` / 共 ${total}` : ""}`;
  }
  if (q.kind === "credits") {
    if (q.total === undefined || q.total === null) return null;
    return `积分 ${q.total}`;
  }
  return null;
}
