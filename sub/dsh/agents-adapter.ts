// 无头代理适配口：父插件「无头代理」扫到这份文件，就把这家当成一个可用的无头代理。
// 约定：从本文件导出 status()，返回这家自己的状态（父插件会在外面补 in_flight / last）。
// 拆库时把这份文件连同兄弟姐妹一起搬走即可，相对路径不变。
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dshStatus, normalizeDsh } from "./dsh.ts";
import { refreshDshQuota } from "./quota.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

async function cfg(): Promise<any> {
  try {
    return normalizeDsh(JSON.parse(await readFile(join(HERE, "data", "config.json"), "utf8")));
  } catch {
    return normalizeDsh(null);
  }
}

export async function status(): Promise<any> {
  const c = await cfg();
  await refreshDshQuota(join(HERE, "data")).catch(() => {});
  return dshStatus(c);
}
