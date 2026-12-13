// Quản trị: chi phí & nhật ký gọi AI (bảng AiCall), lỗi hệ thống (AiCall hỏng, tài liệu/bài học hỏng) — chỉ role admin.
import { prisma } from '../db.ts';
import { randomBytes } from 'node:crypto';
import { DEMO_EMAILS, hashPassword } from '../auth.ts';
import { gatherLessonRequest, geminiProvider } from '../ai/lesson.ts';
import { geminiConfigured } from '../ai/gemini.ts';
import { CONFIG } from '../domain/config.ts';
import { checkGrounding, sanitizeDoc } from '../domain/grounding.ts';
import { fail, fmtDM, isoDate, shortId } from '../http.ts';
import { startJob } from './jobs.ts';
import { getSettings } from './settings.ts';

const DAY = 86_400_000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

export async function costs(range: string, now = new Date()) {
  const today = startOfDay(now);
  const span = ({ today: 1, '7d': 7, '30d': 30 } as Record<string, number>)[range] ?? 1;
  const from = new Date(today.getTime() - (span - 1) * DAY);
  const week = new Date(today.getTime() - 6 * DAY);
  const [calls, students, badMaterials, badLessons] = await Promise.all([
    prisma.aiCall.findMany({ where: { at: { gte: from < week ? from : week } }, orderBy: { at: 'desc' } }),
    prisma.student.findMany({ select: { id: true, fullName: true } }),
    prisma.material.findMany({ where: { status: 'failed', createdAt: { gte: new Date(now.getTime() - DAY) } }, include: { student: true } }),
    prisma.lesson.findMany({ where: { status: 'failed', createdAt: { gte: new Date(now.getTime() - DAY) } }, include: { student: true, concept: true } }),
  ]);
  const name = new Map(students.map((s) => [s.id, s.fullName.split(' ').pop()!]));
  const inRange = calls.filter((c) => c.at >= from);
  const sum = (xs: typeof calls) => xs.reduce((n, c) => n + c.costUsd, 0);
  const days = Array.from({ length: 7 }, (_, i) => {
    const d0 = new Date(week.getTime() + i * DAY), d1 = new Date(d0.getTime() + DAY);
    const xs = calls.filter((c) => c.at >= d0 && c.at < d1);
    return { date: fmtDM(d0), usd: sum(xs), calls: xs.length };
  });
  const weekCalls = calls.filter((c) => c.at >= week); // biểu đồ ngày & theo người luôn là 7 ngày
  const who = [...new Set(weekCalls.map((c) => c.studentId).filter(Boolean))].map((id) => {
    const xs = weekCalls.filter((c) => c.studentId === id);
    return { id, name: name.get(id!) ?? '?', usd: sum(xs), calls: xs.length };
  }).sort((a, b) => b.usd - a.usd);
  const errors = [
    ...calls.filter((c) => !c.ok && c.at >= new Date(now.getTime() - DAY)).map((c) => ({ at: c.at, title: `Lời gọi AI lỗi — ${c.task} (${name.get(c.studentId ?? '') ?? 'hệ thống'})`, detail: c.error ?? '' })),
    ...badMaterials.map((m) => ({ at: m.createdAt, title: `Xử lý tài liệu thất bại — “${m.title}” (${m.student.fullName.split(' ').pop()})`, detail: m.error ?? '' })),
    ...badLessons.map((l) => ({ at: l.createdAt, title: `Bài “${l.concept.name}” chưa giao được (${l.student.fullName.split(' ').pop()})`, detail: l.error ?? '' })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime()).map((e) => ({ ...e, at: `${fmtDM(e.at)} ${hhmm(e.at)}` }));

  return {
    budgetUsd: (await getSettings()).dailyBudgetUsd, range: span === 30 ? '30d' : span === 7 ? '7d' : 'today',
    summary: {
      costUsd: sum(inRange), calls: inRange.length, errors: inRange.filter((c) => !c.ok).length,
      cacheTokens: inRange.reduce((n, c) => n + c.cacheReadTokens, 0),
      inputTokens: inRange.reduce((n, c) => n + c.inputTokens, 0), outputTokens: inRange.reduce((n, c) => n + c.outputTokens, 0),
    },
    days, who, systemUsd: sum(weekCalls.filter((c) => !c.studentId)),
    rows: inRange.slice(0, 200).map((c) => ({
      id: c.id, time: span > 1 ? `${fmtDM(c.at)} ${hhmm(c.at)}` : hhmm(c.at), who: c.studentId ? name.get(c.studentId) ?? '?' : 'hệ thống', whoId: c.studentId,
      task: c.task, model: c.model, inputTokens: c.inputTokens, outputTokens: c.outputTokens, cacheReadTokens: c.cacheReadTokens,
      costUsd: c.costUsd, promptVersion: c.promptVersion, ok: c.ok, error: c.error, durationMs: c.durationMs,
    })),
    errors,
  };
}

export async function listUsers() {
  const users = await prisma.user.findMany({ orderBy: { createdAt: 'desc' }, include: { student: { include: { _count: { select: { enrollments: true, materials: true, lessons: true, attempts: true, aiCalls: true } } } }, sessions: { orderBy: { createdAt: 'desc' }, take: 1 } } });
  return {
    users: users.map((u) => ({
      id: u.id, email: u.email, role: u.role, status: u.status, demo: DEMO_EMAILS.includes(u.email), fullName: u.student?.fullName ?? 'Quản trị', studentCode: u.student?.studentCode ?? null, major: u.student?.major ?? null,
      joined: isoDate(u.createdAt), lastLogin: u.sessions[0] ? isoDate(u.sessions[0].createdAt) : null, counts: u.student?._count ?? null,
    })),
  };
}

async function target(id: string) {
  const u = await prisma.user.findUnique({ where: { id } });
  if (!u) throw fail(404, 'NOT_FOUND', 'Không tìm thấy người dùng');
  if (u.role === 'admin') throw fail(403, 'FORBIDDEN', 'Không thao tác trên tài khoản quản trị');
  return u;
}

export async function setUserStatus(id: string, status: unknown) {
  if (status !== 'active' && status !== 'locked') throw fail(400, 'VALIDATION_ERROR', 'status phải là active hoặc locked');
  const u = await target(id);
  await prisma.$transaction([prisma.user.update({ where: { id }, data: { status } }), ...(status === 'locked' ? [prisma.session.deleteMany({ where: { userId: id } })] : [])]);
  return { ok: true, message: status === 'locked' ? `Đã khóa ${u.email}` : `Đã mở khóa ${u.email}` };
}

/** Không có dịch vụ gửi email nên "quên mật khẩu" đi qua quản trị: cấp mật khẩu tạm, hiện đúng một lần. */
export async function resetPassword(id: string) {
  const u = await target(id);
  if (DEMO_EMAILS.includes(u.email)) throw fail(403, 'FORBIDDEN', 'Tài khoản demo dùng mật khẩu cố định');
  const temp = randomBytes(6).toString('base64url');
  await prisma.$transaction([prisma.user.update({ where: { id }, data: { passwordHash: hashPassword(temp) } }), prisma.session.deleteMany({ where: { userId: id } })]);
  return { tempPassword: temp, message: `Mật khẩu tạm của ${u.email}. Chỉ hiện một lần, hãy gửi cho sinh viên và nhắc đổi lại.` };
}

export async function config() {
  return { settings: await getSettings(), limits: { groundingRetries: CONFIG.ai.groundingRetries, maxPages: CONFIG.ingest.maxPages, weakThreshold: CONFIG.weakThreshold }, keyConfigured: geminiConfigured() };
}

/** Model mà khóa hiện tại gọi được, để chọn thay vì gõ tay. */
export async function listModels() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { models: [] };
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j: any = r?.ok ? await r.json() : {};
  return { models: (j.models ?? []).filter((m: any) => m.supportedGenerationMethods?.includes('generateContent')).map((m: any) => m.name.replace('models/', '')).filter((n: string) => /^gemini-/.test(n) && !/tts|image|computer|robotics|omni|transcribe/.test(n)) };
}

export async function flagged() {
  const rows = await prisma.lesson.findMany({ where: { flag: { not: null } }, orderBy: [{ flag: 'asc' }, { createdAt: 'desc' }], take: 50, include: { student: true, concept: { include: { course: true } }, items: { orderBy: { ord: 'asc' } } } });
  const chunks = await prisma.chunk.findMany({ where: { material: { courseId: { in: [...new Set(rows.map((r) => r.concept.courseId))] } } }, include: { material: true } });
  return {
    lessons: rows.map((l) => {
      const codes = (l.citations as string[] | null) ?? [];
      return {
        id: l.id, flag: l.flag, status: l.status, conceptName: l.concept.name, courseName: l.concept.course.name, student: l.student.fullName, date: fmtDM(l.createdAt), model: l.model,
        sections: ((l.content as any)?.sections ?? []).map((s: any) => ({ title: s.title, blocks: (s.blocks ?? []).filter((b: any) => b.type !== 'memory').map((b: any) => ({ text: String(b.html ?? (b.items ?? b.nodes ?? (b.rows ?? []).map((r: any) => r.join(' · '))).join(' / ')).replace(/<[^>]+>/g, '').slice(0, 600), cite: b.cite ?? null })) })),
        quiz: l.items.map((q) => ({ question: q.question.replace(/<[^>]+>/g, ''), options: q.options, answer: Number(q.answer), cite: (q.sources as string[] | null)?.[0] ?? null })),
        sources: chunks.filter((c) => c.material.studentId === l.studentId && c.material.courseId === l.concept.courseId && codes.includes(c.code)).map((c) => ({ code: c.code, page: c.page, doc: c.material.title, text: c.text.slice(0, 900) })),
      };
    }),
  };
}

/** keep: bài đúng, đóng báo cáo · retract: thu hồi, sinh viên mở lại sẽ được soạn bài mới. */
export async function resolveFlag(id: string, action: unknown) {
  if (action !== 'keep' && action !== 'retract') throw fail(400, 'VALIDATION_ERROR', 'action phải là keep hoặc retract');
  const l = await prisma.lesson.findUnique({ where: { id } });
  if (!l?.flag) throw fail(404, 'NOT_FOUND', 'Không tìm thấy bài bị báo sai');
  await prisma.lesson.update({ where: { id }, data: { flag: 'resolved', ...(action === 'retract' ? { status: 'failed', error: 'Quản trị đã thu hồi bài này' } : {}) } });
  return { ok: true, message: action === 'retract' ? 'Đã thu hồi bài, sinh viên mở lại sẽ được soạn bài mới' : 'Đã đóng báo cáo, bài được giữ lại' };
}

/** Danh sách (sinh viên, khái niệm) soạn thử được. Chỉ tài khoản demo: quản trị không xem tài liệu riêng của sinh viên thật. */
export async function promptTargets() {
  const rows = await prisma.concept.findMany({ where: { chunks: { some: {} }, course: { enrollments: { some: { student: { user: { email: { in: DEMO_EMAILS } } } } } } }, orderBy: { ord: 'asc' }, include: { course: { include: { enrollments: { include: { student: true } } } } } });
  return { targets: rows.map((c) => ({ conceptId: c.id, conceptName: c.name, studentId: c.course.enrollments[0].studentId, student: c.course.enrollments[0].student.fullName })) };
}

/** Soạn thử một bài, chấm bằng đúng cổng bám nguồn, KHÔNG lưu bài cho sinh viên. */
export async function promptTest(body: Record<string, any>) {
  const t = (await promptTargets()).targets.find((x) => x.conceptId === body.conceptId);
  if (!t) throw fail(404, 'NOT_FOUND', 'Chọn khái niệm của tài khoản demo');
  const fast = Boolean(body.fast);
  const job = await startJob('prompt.test', null, { conceptId: t.conceptId }, async (step) => {
    await step('Đang soạn thử', 30);
    const req = await gatherLessonRequest(t.studentId, t.conceptId);
    const t0 = Date.now();
    const out = await geminiProvider.generateLesson(req, undefined, fast);
    await prisma.aiCall.create({ data: { id: shortId('ai'), task: 'prompt_test', provider: 'gemini', promptVersion: 'lesson-v1', model: out.model, inputTokens: out.inputTokens, outputTokens: out.outputTokens, costUsd: out.costUsd, durationMs: Date.now() - t0, ok: true } });
    const doc = sanitizeDoc(out.doc);
    const g = checkGrounding(doc, req.codes, { hasMisconception: req.hasMisconception, sessionMinutes: req.student.sessionMinutes });
    return { test: { ...t, model: out.model, ms: Date.now() - t0, costUsd: out.costUsd, inputTokens: out.inputTokens, outputTokens: out.outputTokens, ok: g.ok, problems: g.problems, citationCount: g.citationCount, sections: doc.sections.map((s) => ({ key: s.key, title: s.title, blocks: s.blocks.length })), quiz: doc.quiz.length } };
  });
  return { jobId: job.id, pollMs: 2000 };
}
