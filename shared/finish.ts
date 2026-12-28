// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

/**
 * 收尾 + 叫醒（各子插件共用一份）。
 *
 * 一次活跑完，做两件事：把结果记进台账（jobs），再看要不要发唤醒。
 * 分开写的原因是这两件事会各自出问题，混在一起就分不清哪一步没做成。
 *
 * 谁发通知，这里有一条明确的界线：
 *   - codex / opencode / workbuddy：没有外部收尾钩子，成功失败都由插件发（always）。
 *   - dsh / marvis / antigravity：agent 自己那侧有收尾钩子（dsh 原生插件、marvis 常驻技能、
 *     antigravity Stop hook），成功那条它们会发；**失败和超时它们发不出来**（那一路根本不结束），
 *     所以插件只补这一半。宁可漏一次成功通知，也不要在同一次跑上叫醒两遍。
 *
 * 台账里记一笔 notified（sent / failed / skipped / no-target），这样「通知丢了」不再是看不见的事：
 * 醒来查 jobs 就知道这条到底叫过没有，叫失败也不用猜。
 */

import { hostWeb, shouldNotifyWake, wakeNotify, wakePort } from "./notify.ts";
import type { JobsBoard } from "./jobs.ts";

export type SettleOpts = {
  /** 通知里的署名，例如 dsh / marvis / antigravity / opencode / workbuddy / codex */
  agent: string;
  cfg?: any;
  logger?: { info?: (m: string) => void; warn?: (m: string) => void };
  /** 日志前缀，例如 “无头 DSH” */
  label?: string;
  /** 成功也发（没有外部收尾钩子的那几家） */
  always?: boolean;
  /** 这一条不用通知（例如人手动 codex_stop 停掉的） */
  skipNotify?: boolean;
  /** 宿主端口；不给就按 wakePort(cfg) 推 */
  port?: number;
  /** 通知里的 source；不给就用 agent（失败时自动补 -fail） */
  source?: string;
};

/** 发唤醒并把结果记进台账。同一条活只发一次（台账里有 notified 就不再发）。 */
export async function notifyJob(ledger: JobsBoard, id: string, opts: SettleOpts): Promise<void> {
  const cur = await ledger.read(id);
  if (cur?.notified) return;
  const port = opts.port ?? wakePort(opts.cfg);
  if (!port) {
    // 认不出本实例的宿主端口：不发。往默认端口猜会打到另一个实例上（#191）。
    await ledger.note(id, { notified: "no-target" });
    opts.logger?.warn?.(`${opts.label ?? opts.agent}：${id} 认不出本实例宿主端口，跳过唤醒（结果留在台账里）`);
    return;
  }
  const host = hostWeb();
  const result = await wakeNotify({
    source: opts.source ?? opts.agent,
    id,
    port,
    password: host && host.port === port ? host.password : "",
  });
  await ledger.note(id, result.ok
    ? { notified: result.accepted === false ? "sent-unaccepted" : "sent" }
    : { notified: "failed", notify_error: result.error });
  if (result.ok && result.accepted === false) {
    // 收到了但没投：分页关着或没有可用的会话。醒来就不会有这一轮，只能靠台账发现。
    opts.logger?.warn?.(`${opts.label ?? opts.agent}：${id} 唤醒被收到但没投递（分页可能关着）`);
  } else if (result.ok) {
    opts.logger?.info?.(`${opts.label ?? opts.agent}：${id} 已发唤醒`);
  } else {
    // 发不出去是看得见的：日志一句 + 台账里一条 notified=failed，醒来的我一眼能认。
    opts.logger?.warn?.(`${opts.label ?? opts.agent}：${id} 唤醒失败 ${result.error}`);
  }
}

/** 记台账 + （按需）叫醒。返回记进去的那条结果，调用方不用再读一遍。 */
export async function settle(
  ledger: JobsBoard,
  id: string,
  r: any,
  extra: Record<string, any>,
  opts: SettleOpts,
): Promise<void> {
  await ledger.finish(id, r, extra);
  if (opts.skipNotify) {
    await ledger.note(id, { notified: "skipped" });
    return;
  }
  if (!shouldNotifyWake(opts.cfg)) {
    await ledger.note(id, { notified: "off" });
    return;
  }
  const failed = r?.ok !== true || r?.timedOut === true;
  if (!failed && !opts.always) {
    // 成功那条交给 agent 自己的收尾钩子，插件不重复叫。
    await ledger.note(id, { notified: "agent-side" });
    return;
  }
  await notifyJob(ledger, id, { ...opts, source: `${opts.agent}${failed ? "-fail" : ""}` });
}
