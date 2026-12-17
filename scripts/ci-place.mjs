/*
 * 把本仓库放进宿主（whalelife）的 plugins/agents 下，并生成一份只查本插件的 tsconfig。
 * 给 GitHub Actions 的 typecheck 用，本地也能跑（宿主目录不能是插件自己）。
 *
 * 用法：node scripts/ci-place.mjs <宿主目录>
 */
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = resolve(process.argv[2] ?? process.cwd());
const src = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(host, 'plugins', 'agents');
if (resolve(src) === resolve(dest)) throw Error('宿主目录指到插件自己了，拒绝覆盖：' + dest);

rmSync(dest, { recursive: true, force: true });
mkdirSync(dirname(dest), { recursive: true });
cpSync(src, dest, {
  recursive: true,
  filter: (p) => {
    const name = p.split(/[\\/]/).pop() ?? '';
    if (name === '.git' || name === 'data' || name === 'node_modules') return false;
    if (name.includes('.bak-')) return false;
    return true;
  },
});

const cfg = {
  extends: './tsconfig.json',
  compilerOptions: {
    baseUrl: '.',
    paths: { whalelife: ['./core/context.ts'] },
    noEmit: true,
  },
  include: ['plugins/agents/index.ts', 'plugins/agents/sub/*/index.ts'],
};
writeFileSync(join(host, 'tsconfig.agents-check.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
console.log('placed ' + dest);
