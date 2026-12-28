/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! OpenCode 的「额度」：它没有远程余额这个概念（不收订阅费、账号侧不提供余额接口，
 *  子插件那个 012 号活已经查过一遍：/api/experimental/usage/limits 回 null、auth list 空）。
 *  能拿到的是本地用量：`opencode-cli stats --json` 会给会话数、prompt 数、token 与花费。
 *  所以卡片上显示的是「用量」，不是「余额」——写清楚，别让人以为漏了一行。
 */
import { spawnSync } from "node:child_process";
import { writeQuota } from "../../shared/quota.ts";
import type { Quota } from "../../shared/quota.ts";
import { findOpenCodeCli } from "./opencode.ts";
import type { OpenCodeConfig } from "./opencode.ts";

/** 跑 CLI 要一两秒，别每次读 status 都跑。 */
const TTL_MS = 300_000;
let lastAt = 0;

function num(v: any): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 跑一次 `stats --json`，成功就写 data/quota.json。返回快照或 null。 */
export async function fetchOpenCodeQuota(cfg: OpenCodeConfig, dataDir: string): Promise<Quota | null> {
  const cli = findOpenCodeCli(cfg);
  if (!cli) return null;
  let out = "";
  try {
    const r = spawnSync(cli.path, ["stats", "--json"], {
      encoding: "utf8",
      timeout: 25_000,
      windowsHide: true,
    });
    if (r.error || r.status !== 0) return null;
    out = `${r.stdout ?? ""}`;
  } catch {
    return null;
  }
  let j: any = null;
  try {
    j = JSON.parse(out.slice(out.indexOf("{")));
  } catch {
    return null;
  }
  const prompts = num(j?.prompts);
  const sessions = num(j?.sessions);
  const tokens = (num(j?.tokens?.input) ?? 0) + (num(j?.tokens?.output) ?? 0);
  if (prompts === null && sessions === null && !tokens) return null;
  const cost = num(j?.cost);
  const q: Quota = {
    at: Date.now(),
    kind: "usage",
    prompts,
    tokens: tokens || null,
    cost,
    note: sessions !== null ? `${sessions} 个会话` : null,
  };
  await writeQuota(dataDir, q);
  lastAt = q.at;
  return q;
}

/** TTL 内不重跑。 */
export async function refreshOpenCodeQuota(cfg: OpenCodeConfig, dataDir: string): Promise<boolean> {
  if (Date.now() - lastAt < TTL_MS) return false;
  return (await fetchOpenCodeQuota(cfg, dataDir)) !== null;
}
