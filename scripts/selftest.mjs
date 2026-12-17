/*
 * agents 自检（不需要宿主，不起任何服务）：
 *   1) 清单一致：父 plugin.yaml 的 sub 列表 = sub/ 下的目录，每个子插件的 id / version 对得上
 *   2) 每个 .ts 过一遍 node --check（语法，含类型的）
 *   3) 跑 package.mjs 打一个包到临时目录，把包头解出来核对：
 *      不含 data/、不含 *.bak-、五个子插件齐全、文件数与 JSON 回执一致
 *
 * 用法：node scripts/selftest.mjs
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = [];
const line = (s) => console.log('  ' + s);

function field(text, name) {
  const m = text.match(new RegExp('^' + name + ':\\s*(.+?)\\s*$', 'm'));
  return m ? m[1].replace(/^["']|["']$/g, '') : '';
}

// ---- 1. 清单 ----
console.log('[1] 清单');
const parent = readFileSync(join(root, 'plugin.yaml'), 'utf8');
const parentId = field(parent, 'id');
const parentVer = field(parent, 'version');
const subs = (field(parent, 'sub').replace(/^\[|\]$/g, '')).split(',').map((s) => s.trim()).filter(Boolean);
const subDirs = readdirSync(join(root, 'sub'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
if (parentId !== 'agents') fail.push('父插件 id 不是 agents：' + parentId);
if (!/^\d+\.\d+\.\d+$/.test(parentVer)) fail.push('父插件 version 不像样：' + parentVer);
if (JSON.stringify([...subs].sort()) !== JSON.stringify(subDirs)) {
  fail.push('sub 列表 [' + subs.join(',') + '] 和目录 [' + subDirs.join(',') + '] 对不上');
}
for (const name of subs) {
  const yaml = join(root, 'sub', name, 'plugin.yaml');
  try {
    const t = readFileSync(yaml, 'utf8');
    const id = field(t, 'id');
    const ver = field(t, 'version');
    if (id !== name) fail.push(`sub/${name}/plugin.yaml id=${id}，应是 ${name}`);
    if (ver !== parentVer) fail.push(`sub/${name} version=${ver}，父插件是 ${parentVer}`);
  } catch (e) {
    fail.push(`读不到 sub/${name}/plugin.yaml：${e.message}`);
  }
  if (!statSync(join(root, 'sub', name, 'index.ts'), { throwIfNoEntry: false })) fail.push(`sub/${name} 缺 index.ts`);
}
line(`父 ${parentId} ${parentVer} · 子插件 ${subs.length} 个：${subs.join(' / ')}`);

// ---- 2. 语法 ----
console.log('[2] node --check');
const tsFiles = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'data' || e.name === 'node_modules') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.isFile() && e.name.endsWith('.ts')) tsFiles.push(full);
  }
})(root);
// 仓库自己没有 package.json，node --check 会把 .ts 当 CJS 解析；
// 搭一个带 {"type":"module"} 的临时镜像，再逐个查。
const mirror = mkdtempSync(join(tmpdir(), 'agents-tscheck-'));
try {
  writeFileSync(join(mirror, 'package.json'), '{"type":"module"}');
  let checked = 0;
  for (const f of tsFiles.sort()) {
    const rel = relative(root, f);
    const dst = join(mirror, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(f, dst);
    const r = spawnSync(process.execPath, ['--check', dst], { encoding: 'utf8' });
    if (r.status === 0) { checked++; continue; }
    const err = (r.stderr || r.stdout || '').trim().split('\n').slice(0, 3).join(' | ').replaceAll(mirror, '.');
    fail.push('node --check ' + rel + ' 失败：' + err);
  }
  line('检查 ' + checked + ' 个 .ts');
} finally {
  rmSync(mirror, { recursive: true, force: true });
}

// ---- 3. 打包 ----
console.log('[3] 打包');
const out = mkdtempSync(join(tmpdir(), 'agents-pkg-'));
try {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'package.mjs'), out], { encoding: 'utf8' });
  if (r.status !== 0) {
    fail.push('package.mjs 退出 ' + r.status + '：' + (r.stderr || r.stdout || '').trim().split('\n').slice(0, 3).join(' | '));
  } else {
    const json = JSON.parse(r.stdout);
    line(`${json.filename} · ${json.sizeBytes} 字节 · ${json.fileCount} 文件`);
    const paths = json.files;
    for (const need of ['plugin.yaml', 'index.ts', ...subs.flatMap((n) => [`sub/${n}/plugin.yaml`, `sub/${n}/index.ts`])]) {
      if (!paths.includes(need)) fail.push('包里缺 ' + need);
    }
    if (paths.some((p) => p.includes('/data/') || p.startsWith('data/'))) fail.push('包里混进了 data/');
    if (paths.some((p) => p.includes('.bak-'))) fail.push('包里混进了 .bak- 文件');
    if (paths.some((p) => p.startsWith('.github/'))) fail.push('包里混进了 .github/');
    // 包头再解一次，核对和 JSON 回执一致
    const raw = gunzipSync(readFileSync(join(out, json.filename)));
    const nl = raw.indexOf(0x0a);
    const header = JSON.parse(raw.subarray(0, nl).toString('utf8'));
    if (header.format !== 1) fail.push('包头 format=' + header.format);
    if (header.files.length !== json.fileCount) fail.push(`包头文件数 ${header.files.length} ≠ 回执 ${json.fileCount}`);
    const hp = header.files.map((f) => f.path).join('\n');
    if (hp !== paths.join('\n')) fail.push('包头文件清单和回执对不上');
    if (!json.filename.startsWith(parentId + '-' + parentVer)) fail.push('包名和 plugin.yaml 的 id/version 不一致：' + json.filename);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

console.log('');
if (fail.length) {
  console.error('自检没通过：');
  for (const f of fail) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log('自检通过');
