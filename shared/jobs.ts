// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

/**
 * 派活台账（各子插件共用一份实现）。
 *
 * 用途：一条活从「派出」到「验收」之间的状态留在 data/jobs/<id>.json 里。
 *   running  = 已派出、还没跑完（也可能是插件 reload 之后没人收尾的那一条）
 *   finished = 跑完了，结果在 runs/，等验收
 *   acked    = 验过了，可以清
 *
 * 为什么落盘：插件 reload 会把内存里的等待打断，但子进程还在跑、结果照样落地。
 * 有了这份台账，醒来（或心跳兜底）时看一眼就知道「派出去还没等到 notify」的有哪些，
 * 不会因为通知丢了就一路干等。只记事实，不做判断——验收仍然是人的事。
 */

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type JobState = "running" | "finished" | "acked";

export type JobsBoard = {
  dir: string;
  begin(id: string, prompt: string, extra?: Record<string, any>): Promise<void>;
  finish(id: string, r: any, extra?: Record<string, any>): Promise<void>;
  read(id: string): Promise<any>;
  list(): Promise<any[]>;
  ack(id?: string): Promise<string[]>;
  /** 给已经在台账里的一条补记几笔（例如通知发出去没有），不新建、不改状态。 */
  note(id: string, patch: Record<string, any>): Promise<void>;
  /** 还没验收的（running + finished），新的在前。 */
  inFlight(now?: number): Promise<any[]>;
  view(j: any, now?: number): any;
};

/** 一条活最多留多少条台账（最老的、且已验收的先清；没收尾的一条都不删）。 */
const DEFAULT_KEEP = 40;

export function makeJobs(dir: string, keep = DEFAULT_KEEP): JobsBoard {
  const pathOf = (id: string) => join(dir, id + ".json");

  async function write(j: any) {
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(pathOf(j.id), JSON.stringify(j, null, 2), "utf8");
    } catch {
      /* 记不上不影响干活 */
    }
  }

  async function read(id: string): Promise<any> {
    try {
      return JSON.parse(await readFile(pathOf(id), "utf8"));
    } catch {
      return {};
    }
  }

  async function list(): Promise<any[]> {
    const out: any[] = [];
    try {
      const names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
      for (const n of names) {
        const j = await read(n.replace(/\.json$/, ""));
        if (j?.id) out.push(j);
      }
    } catch {
      /* 还没有台账 */
    }
    return out.sort((a, b) => (b.started ?? 0) - (a.started ?? 0));
  }

  /** 超过上限就清最老的、且已经验收过的那些；没收尾的一条都不删。 */
  async function trim() {
    try {
      const names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
      let left = names.length - keep;
      if (left <= 0) return;
      for (const n of names) {
        if (left <= 0) break;
        const j = await read(n.replace(/\.json$/, ""));
        if (j.state === "acked") {
          await rm(join(dir, n), { force: true }).catch(() => {});
          left--;
        }
      }
    } catch {
      /* 清不掉就算了 */
    }
  }

  /** 派出即记账：这一条一直挂到验收为止，中途 reload / 掉通知都不丢。 */
  async function begin(id: string, prompt: string, extra: Record<string, any> = {}) {
    await write({
      id,
      state: "running" as JobState,
      started: Date.now(),
      prompt: String(prompt ?? "").slice(0, 300),
      ...extra,
    });
  }

  async function finish(id: string, r: any, extra: Record<string, any> = {}) {
    const prev = await read(id);
    const ended = Date.now();
    await write({
      ...prev,
      id,
      state: "finished" as JobState,
      ended,
      seconds: Math.round((ended - (prev.started ?? ended)) / 100) / 10,
      ok: !!r?.ok,
      error: r?.ok ? undefined : String(r?.error ?? "").slice(0, 500),
      ...extra,
    });
    await trim();
  }

  /** 补记：只给已经在台账里的那条加字段，不新建、不改状态。 */
  async function note(id: string, patch: Record<string, any>) {
    const prev = await read(id);
    if (!prev?.id) return;
    await write({ ...prev, ...patch });
  }

  /** 标已验收：给 id 就标那一条，不给就把所有 finished 的标掉。 */
  async function ack(id?: string): Promise<string[]> {
    const done: string[] = [];
    for (const j of await list()) {
      if (j.state === "finished" && (!id || j.id === id)) {
        await write({ ...j, state: "acked" as JobState, acked: Date.now() });
        done.push(j.id);
      }
    }
    return done;
  }

  function view(j: any, now = Date.now()): any {
    const elapsed = Math.round(((j.ended ?? now) - (j.started ?? now)) / 1000);
    const silent = Math.round((now - (j.ended ?? j.started ?? now)) / 1000);
    return {
      id: j.id,
      state: j.state,
      seconds: elapsed,
      ok: j.state === "finished" ? !!j.ok : undefined,
      prompt: String(j.prompt ?? "").slice(0, 80),
      session_id: j.session_id,
      conversation_id: j.conversation_id,
      error: j.error,
      /** 醒来后补记的那条（不是真跑完的结果，只是把挂住的 running 收下来） */
      reconciled: j.reconciled ? true : undefined,
      /** running 且超过派它时给的时限还没结束：大概进程没了、通知也丢了 */
      stale: j.state === "running" && elapsed > (Number(j.timeout_seconds) || 600) + 30,
      /** finished 但很久没验收：提醒该 ack 了 */
      unacked_for: j.state === "finished" ? silent : undefined,
    };
  }

  return {
    dir,
    begin,
    finish,
    read,
    list,
    ack,
    note,
    view,
    inFlight: async (now = Date.now()) => (await list()).filter((j) => j.state !== "acked").map((j) => view(j, now)),
  };
}
