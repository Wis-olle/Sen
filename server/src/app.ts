import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { prisma } from './db.ts';
import { SESSION_COOKIE, demoEnabled, destroySession, type AuthEnv } from './auth.ts';
import { HttpError, clientIp, errorJson, initialOf, readJson } from './http.ts';
import { api } from './routes/api.ts';
import { geminiConfigured } from './ai/gemini.ts';
import { login, register } from './services/account.ts';
import { getSettings } from './services/settings.ts';
import type { Context } from 'hono';

export const app = new Hono<AuthEnv>();
app.use('*', secureHeaders());
// thời gian xử lý trong máy chủ (không tính đường truyền) — xem ở DevTools › Network › Timing
app.use('*', async (c, next) => { const t = performance.now(); await next(); c.header('Server-Timing', `app;dur=${Math.round(performance.now() - t)}`); });

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json(errorJson(err), err.status as 400);
  console.error(err);
  return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Lỗi máy chủ, thử lại sau' } }, 500);
});

app.get('/api/health', async (c) => {
  await prisma.$queryRaw`select 1`;
  const s = await getSettings();
  return c.json({ ok: true, time: new Date().toISOString(), ai: { provider: 'gemini', configured: geminiConfigured(), model: s.model, fastModel: s.fastModel } });
});

// Trang đăng nhập hỏi trước khi có phiên: có hiện tài khoản demo / nút đăng ký không
app.get('/api/public-config', async (c) => c.json({ demo: demoEnabled(), allowRegister: (await getSettings()).allowRegister }));

type LoggedIn = { user: { role: string; student: { id: string; fullName: string; studentCode: string; major: string; cohort: string } | null }; sid: string };
function startSession(c: Context, { user, sid }: LoggedIn) {
  // Secure khi chạy sau HTTPS; local http thì bỏ để cookie còn được lưu
  setCookie(c, SESSION_COOKIE, sid, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 30 * 86_400, secure: Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production' });
  const s = user.student;
  return c.json({
    student: s ? { id: s.id, fullName: s.fullName, initial: initialOf(s.fullName), studentCode: s.studentCode, major: s.major, cohort: s.cohort, role: user.role } : null,
    redirect: user.role === 'admin' ? 'admin-costs.html' : 'app-dashboard.html',
  });
}

app.post('/api/auth/login', async (c) => {
  const body = await readJson(c);
  return startSession(c, await login(body.email, body.password, clientIp(c)));
});

app.post('/api/auth/register', async (c) => startSession(c, await register(await readJson(c), clientIp(c))));

app.post('/api/auth/logout', async (c) => {
  await destroySession(getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  return c.body(null, 204);
});

app.route('/api', api);
app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: { code: 'NOT_FOUND', message: 'Không có đường dẫn này' } }, 404) : c.text('Not found', 404)));
