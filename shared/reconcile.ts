// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

/**
 * 醒来后补记（各子插件共用）。
 *
 * 场景：插件 worker 被 reload 或闲置休眠时，正在等的那次调用就断在半路 —— 外部进程 / 守护进程可能还在跑，
 * 但它收尾时没人接手，data/jobs 里那条会一直停在 running。不处理的话，页面一直亮着「在跑」，
 * 心跳醒来时也分不清是「真在跑」还是「上一任留下的孤儿」。
 *
 * 做法（只读台账、只写台账，绝不碰进程）：
 *   - 启动时扫一遍 running 的条目；
 *   - 已经过了「派出时间 + 它自己的时限 + 30 秒」还没收尾的，补记成 finished（ok:false，
 *     error 里写明是醒来后补记、真结果去哪儿核对）；
 *   - 还没到点的，排一个到点的复查（unref，不挡休眠），到点还 running 就补记。
 *
 * 为什么按时限判、不是查 pid：这五家跑的是外部守护进程或 CLI，pid 要么拿不到、要么不归我们管，
 * 认错还会误杀（同 #90 的教训）。时限是台账里本来就有的东西，判得准也判得起。
 */

import type { JobsBoard } from "./jobs.ts";

/** 时限之外再宽限这么久才判「没人收尾」，免得跟正常超时收尾抢。 */
const GRACE_MS = 30_000;

export type ReconcileOpts = {
  ledger: JobsBoard;
  /** 日志前缀，例如 "无头 DSH" */
  label: string;
  logger?: { info?: (m: string) => void };
  /** 台账里没写 timeout_seconds 时用这个（秒） */
  defaultTimeout?: number;
  /** 补记完叫一声（唤醒里 source 用 xxx-stale）；发不出去不影响补记 */
  onSettled?: (id: string) => void | Promise<void>;
  /** 「真结果可能在哪儿」的一句提示，接在补记的 error 后面 */
  where?: string;
};

export function reconcileJobs(opts: ReconcileOpts): void {
  const { ledger, label } = opts;
  const fallback = Math.max(60, Number(opts.defaultTimeout) || 600) * 1000;
  const where = opts.where ?? "结果请去 runs/ 或它自己的会话记录核对";

  /** 补记这一条：再读一次确认它确实还停在 running（这期间可能已经自己收尾了）。 */
  const settle = async (id: string) => {
    const cur = await ledger.read(id);
    if (cur?.state !== "running") return;
    await ledger.finish(
      id,
      {
        ok: false,
        error: `醒来后补记：派出后超过时限仍无收尾（多半是上一任 worker 睡着了或被 reload），${where}`,
      },
      { reconciled: true },
    );
    opts.logger?.info?.(`${label}：${id} 醒来后补记收尾（超过时限仍无收尾）`);
    try { await opts.onSettled?.(id); } catch { /* 叫不起来不影响补记 */ }
  };

  const check = async () => {
    let jobs: any[] = [];
    try {
      jobs = (await ledger.list()).filter((j) => j.state === "running");
    } catch {
      return;
    }
    const now = Date.now();
    for (const j of jobs) {
      const limit = Number(j.timeout_seconds) > 0 ? Number(j.timeout_seconds) * 1000 : fallback;
      const deadline = (j.started ?? now) + limit + GRACE_MS;
      if (now >= deadline) {
        await settle(j.id).catch(() => {});
        continue;
      }
      const timer = setTimeout(() => void settle(j.id).catch(() => {}), deadline - now);
      (timer as any).unref?.();
    }
  };

  void check().catch(() => {});
}
