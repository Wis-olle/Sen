// Đóng gói cho Vercel theo Build Output API v3: API → một hàm Node, ui-v2 → tệp tĩnh trên CDN.
// Gộp bằng esbuild vì mã chạy thẳng .ts (import đuôi .ts) mà bộ dựng mặc định của Vercel không hiểu.
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const run = (cmd) => execSync(cmd, { stdio: 'inherit' });
run('npx prisma generate');

if (Object.keys(process.env).some((k) => k.endsWith('TURSO_DATABASE_URL') && process.env[k])) {
  run('node scripts/db-apply.ts');
  run('node prisma/seed.ts');
} else if (process.env.VERCEL) throw new Error('Chưa nối cơ sở dữ liệu Turso vào dự án (thiếu TURSO_DATABASE_URL)');

const out = '../.vercel/output', fn = `${out}/functions/api.func`;
rmSync(out, { recursive: true, force: true });
mkdirSync(fn, { recursive: true });
cpSync('../ui-v2', `${out}/static`, { recursive: true });

await build({
  entryPoints: ['src/vercel.ts'], outfile: `${fn}/index.mjs`, bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'warning',
  external: ['@prisma/adapter-better-sqlite3'], // chỉ dùng khi chạy cục bộ
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const json = (p, o) => writeFileSync(p, JSON.stringify(o, null, 2));
json(`${fn}/.vc-config.json`, { runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, maxDuration: 300, regions: ['iad1'] }); // cùng khu vực với Turso (aws-us-east-1): mỗi truy vấn ~1 ms thay vì ~220 ms đi về Singapore–Mỹ
json(`${fn}/package.json`, { type: 'module' });
json(`${out}/config.json`, {
  version: 3,
  routes: [
    { src: '/(.*)', headers: { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'strict-origin-when-cross-origin' }, continue: true },
    { src: '/assets/(.*)', headers: { 'Cache-Control': 'public, max-age=86400' }, continue: true },
    { src: '/api/.*', dest: '/api' },
    { handle: 'filesystem' },
    { src: '/([a-z0-9-]+)', dest: '/$1.html', check: true },
  ],
});
console.log('Đã đóng gói vào .vercel/output');
