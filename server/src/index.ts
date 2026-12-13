// Chạy cục bộ: API + ui-v2 tĩnh trên một cổng. Trên Vercel: API là src/vercel.ts, ui-v2 do CDN phục vụ (scripts/vercel-build.mjs).
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { app } from './app.ts';
import { reapStaleJobs } from './services/jobs.ts';

// HTML/JS/CSS luôn hỏi lại máy chủ (304 nếu chưa đổi) — không thì trình duyệt giữ shell.js cũ sau mỗi lần sửa
app.use('/*', async (c, next) => {
  await next();
  if (!c.req.path.startsWith('/api/') && !/\.(svg|png|jpe?g|webp|woff2?|json|lottie)$/i.test(c.req.path)) c.header('Cache-Control', 'no-cache');
});
// /app-dashboard → /app-dashboard.html
app.use('/*', serveStatic({ root: '../ui-v2', rewriteRequestPath: (p) => (p === '/' || /\.[a-z0-9]+$/i.test(p) ? p : `${p}.html`) }));

export { app };

if (import.meta.main) {
  const n = await reapStaleJobs(0); // tiến trình vừa khởi động thì không việc nào còn chạy
  if (n) console.log(`Đã đánh dấu ${n} việc nền dở dang là lỗi (máy chủ khởi động lại)`);
  const port = Number(process.env.PORT ?? 3000);
  serve({ fetch: app.fetch, port }, () => console.log(`Sen server: http://localhost:${port}`));
}
