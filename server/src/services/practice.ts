// Luyện tập: 5 câu, ưu tiên câu từng sai rồi câu lâu chưa gặp của khái niệm yếu; thiếu thì AI soạn câu mới. Tiến độ: số liệu học tập.
import { prisma } from '../db.ts';
import { CONFIG } from '../domain/config.ts';
import { effectiveScore, masteryView } from '../domain/mastery.ts';
import { daysBetween } from '../domain/planner.ts';
import { fail, fmtDM, isoDate } from '../http.ts';
import { generateItems } from '../ai/diagnostic.ts';
import { recomputePlan, latestPlan } from './diagnostic.ts';
import { gradeItems } from './grading.ts';

type StudentRow = { id: string; sessionMinutes: number; freeSlots: unknown };
const SIZE = 5;
const DAY = 86_400_000;

async function ownCourse(studentId: string, courseId: string) {
  const enr = await prisma.enrollment.findUnique({ where: { studentId_courseId: { studentId, courseId } }, include: { course: true } });
  if (!enr) throw fail(404, 'NOT_FOUND', 'Không tìm thấy môn học của bạn');
  return enr;
}

/** Câu luyện được: câu luyện tập đã soạn, câu bài học đã làm, câu chẩn đoán đã nộp (không lộ đề đang mở). */
const pool = (courseId: string, studentId: string, conceptId?: string) => ({
  concept: { courseId, ...(conceptId ? { id: conceptId } : {}) },
  OR: [{ lessonId: null, diagnosticId: null }, { attempts: { some: { studentId } } }],
});

export async function getPractice(student: StudentRow, courseId: string, opts: { conceptId?: string; fresh?: boolean }, now = new Date()) {
  const enr = await ownCourse(student.id, courseId);
  const load = () => prisma.quizItem.findMany({ where: pool(courseId, student.id, opts.conceptId), include: { concept: true, attempts: { where: { studentId: student.id }, orderBy: { at: 'desc' }, take: 1 } } });
  const masteries = await prisma.mastery.findMany({ where: { studentId: student.id, concept: { courseId } } });
  const score = (id: string) => { const m = masteries.find((x) => x.conceptId === id); return m ? effectiveScore(m, now) : 0; };
  let rows = await load();
  // câu vừa trả lời đúng trong 24 giờ thì chưa cần hỏi lại
  const due = (r: (typeof rows)[number]) => !r.attempts[0] || !r.attempts[0].correct || now.getTime() - r.attempts[0].at.getTime() > DAY;
  let made: string[] = [];
  let aiError: string | null = null;
  if (opts.fresh || rows.filter(due).length < SIZE) {
    const concepts = await prisma.concept.findMany({ where: { courseId, chunks: { some: {} } }, orderBy: { ord: 'asc' } });
    if (!concepts.length) throw fail(409, 'COURSE_NOT_READY', 'Môn chưa có bản đồ kiến thức. Tải tài liệu ở Kho học liệu trước.');
    const target = opts.conceptId ? [opts.conceptId] : [...concepts].sort((a, b) => score(a.id) - score(b.id)).slice(0, 3).map((c) => c.id);
    const mistakes = await prisma.memory.findMany({ where: { studentId: student.id, kind: 'misconception', active: true, conceptId: { in: target } }, take: 4 });
    try {
      made = await generateItems({ studentId: student.id, courseId, task: 'practice', count: SIZE, conceptIds: target, mistakes: mistakes.map((m) => m.text), avoid: rows.filter((r) => target.includes(r.conceptId)).slice(0, 15).map((r) => r.question.replace(/<[^>]+>/g, '').slice(0, 90)) });
      rows = await load();
    } catch (e) {
      aiError = (e as Error).message;
      if (!rows.length) throw e; // còn câu cũ thì cho luyện câu cũ
    }
  }
  const rank = (r: (typeof rows)[number]) => {
    const a = r.attempts[0];
    return (made.includes(r.id) ? 0 : a && !a.correct ? 1 : !a ? 2 : due(r) ? 3 : 4) * 1000 + score(r.conceptId);
  };
  const items = [...rows].sort((a, b) => rank(a) - rank(b)).slice(0, SIZE);
  return {
    courseId, courseName: enr.course.name, aiError, fresh: made.length > 0,
    items: items.map((q) => ({ id: q.id, conceptId: q.conceptId, conceptName: q.concept.name, questionHtml: q.question, options: q.options, difficulty: q.difficulty, retry: Boolean(q.attempts[0] && !q.attempts[0].correct) })),
  };
}

export async function submitPractice(student: StudentRow, courseId: string, answers: unknown, now = new Date()) {
  await ownCourse(student.id, courseId);
  const ids = Array.isArray(answers) ? answers.map((a: any) => String(a?.quizItemId ?? '')) : [];
  const items = await prisma.quizItem.findMany({ where: { id: { in: ids }, ...pool(courseId, student.id) }, include: { concept: true } });
  if (!items.length) throw fail(400, 'VALIDATION_ERROR', 'Không có câu nào để chấm');
  const g = await gradeItems(student.id, items, answers, 'luyện tập', now);
  const plan = (await latestPlan(student.id, courseId)) ? (await recomputePlan(student, courseId, `sau buổi luyện tập ${fmtDM(now)} đúng ${g.correct}/${g.total} câu`, now)).plan : null;
  return {
    ...g, planVersion: plan?.version ?? null,
    perItem: g.perItem.map((p) => { const q = items.find((x) => x.id === p.quizItemId)!; return { ...p, explanation: (!p.correct && q.explanationWrong) || q.explanation || '', source: (q.sources as string[] | null)?.[0] ?? null }; }),
  };
}

export async function progress(student: StudentRow, courseId: string, now = new Date()) {
  const enr = await ownCourse(student.id, courseId);
  const since = new Date(now.getTime() - 13 * DAY); since.setHours(0, 0, 0, 0);
  const [concepts, masteries, attempts, memories, lessons, total] = await Promise.all([
    prisma.concept.findMany({ where: { courseId }, orderBy: { ord: 'asc' } }),
    prisma.mastery.findMany({ where: { studentId: student.id, concept: { courseId } } }),
    prisma.attempt.findMany({ where: { studentId: student.id, at: { gte: since }, quizItem: { concept: { courseId } } }, select: { at: true, correct: true } }),
    prisma.memory.findMany({ where: { studentId: student.id, concept: { courseId } }, orderBy: { createdAt: 'desc' } }),
    prisma.lesson.findMany({ where: { studentId: student.id, status: 'ready', concept: { courseId }, items: { some: { attempts: { some: { studentId: student.id } } } } }, orderBy: { createdAt: 'desc' }, select: { id: true, rating: true, concept: { select: { name: true } }, items: { select: { attempts: { where: { studentId: student.id }, orderBy: { at: 'desc' }, take: 1, select: { at: true, correct: true } } } } } }),
    prisma.attempt.count({ where: { studentId: student.id, quizItem: { concept: { courseId } } } }),
  ]);
  const view = concepts.map((c) => { const m = masteries.find((x) => x.conceptId === c.id); return { conceptId: c.id, name: c.name, assessed: Boolean(m), ...masteryView(m ? effectiveScore(m, now) : 0) }; });
  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(since.getTime() + i * DAY), iso = isoDate(d);
    const xs = attempts.filter((a) => isoDate(a.at) === iso);
    return { date: iso, label: fmtDM(d), correct: xs.filter((a) => a.correct).length, total: xs.length };
  });
  let streak = 0;
  for (let i = 13; i >= 0; i--) { if (days[i].total) streak++; else if (i < 13) break; }
  const right = attempts.filter((a) => a.correct).length;
  return {
    courseId, courseName: enr.course.name, threshold: CONFIG.weakThreshold,
    readiness: view.length ? Math.round(view.reduce((n, c) => n + c.score, 0) / view.length) : null,
    daysToExam: enr.examDate && daysBetween(now, enr.examDate) >= 0 ? daysBetween(now, enr.examDate) : null,
    assessed: masteries.length > 0, strong: view.filter((c) => c.score >= CONFIG.weakThreshold).length,
    concepts: [...view].sort((a, b) => a.score - b.score), days, streak,
    accuracy14: attempts.length ? Math.round((right / attempts.length) * 100) : null, answered14: attempts.length, answeredTotal: total,
    lessons: lessons.slice(0, 8).map((l) => { const t = l.items.flatMap((i) => i.attempts); return { id: l.id, conceptName: l.concept.name, correct: t.filter((x) => x.correct).length, total: t.length, date: t[0] ? fmtDM(t[0].at) : '', rating: l.rating, href: `app-lesson.html?lesson=${l.id}` }; }),
    lessonCount: lessons.length,
    memories: memories.map((m) => ({ id: m.id, kind: m.kind, text: m.text, evidence: m.evidence, active: m.active })),
  };
}

/** Ô tìm kiếm trên thanh đầu: khái niệm và tài liệu của chính sinh viên. */
export async function search(studentId: string, q: string) {
  const key = q.trim().toLocaleLowerCase('vi');
  if (key.length < 2) return { results: [] };
  const [concepts, materials] = await Promise.all([
    prisma.concept.findMany({ where: { course: { enrollments: { some: { studentId } } } }, include: { course: true } }),
    prisma.material.findMany({ where: { studentId }, include: { course: true } }),
  ]);
  const hit = (s: string) => s.toLocaleLowerCase('vi').includes(key); // LIKE của SQLite không hiểu chữ hoa tiếng Việt
  return {
    results: [
      ...concepts.filter((c) => hit(c.name)).slice(0, 6).map((c) => ({ kind: 'concept', title: c.name, sub: c.course.name, href: `app-lesson.html?course=${c.courseId}&concept=${c.id}` })),
      ...materials.filter((m) => hit(m.title)).slice(0, 4).map((m) => ({ kind: 'material', title: m.title, sub: m.course.name, href: 'app-library.html' })),
    ],
  };
}

/** Chuông thông báo: suy ra từ dữ liệu hiện tại, không lưu bảng riêng. */
export async function notifications(studentId: string, now = new Date()) {
  const [enrs, bad, lessons, plans] = await Promise.all([
    prisma.enrollment.findMany({ where: { studentId }, include: { course: true } }),
    prisma.material.findMany({ where: { studentId, status: 'failed' }, orderBy: { createdAt: 'desc' }, take: 3 }),
    prisma.lesson.findMany({ where: { studentId, flag: 'resolved' }, orderBy: { createdAt: 'desc' }, take: 2, include: { concept: true } }),
    prisma.studyPlan.findMany({ where: { studentId }, orderBy: { version: 'desc' }, include: { items: { include: { concept: true } } } }),
  ]);
  const out: Array<{ icon: string; title: string; sub: string; href: string }> = [];
  for (const e of enrs) if (e.examDate) {
    const d = daysBetween(now, e.examDate);
    if (d >= 0 && d <= 7) out.push({ icon: 'flag', title: d === 0 ? `Hôm nay thi ${e.course.name}` : `Còn ${d} ngày tới kỳ thi ${e.course.name}`, sub: e.examRoom ? `Phòng ${e.examRoom}` : fmtDM(e.examDate), href: `app-plan.html?course=${e.courseId}` });
    else if (d < 0) out.push({ icon: 'calendar', title: `Ngày thi ${e.course.name} đã qua`, sub: 'Cập nhật ngày thi mới để lịch xếp đúng', href: 'app-term.html' });
  }
  const today = isoDate(now), seen = new Set<string>();
  for (const p of plans) {
    if (seen.has(p.courseId)) continue;
    seen.add(p.courseId);
    const it = p.items.find((i) => i.status !== 'done' && isoDate(i.date) === today);
    if (it) out.push({ icon: 'book-open', title: `Hôm nay học: ${it.concept.name}`, sub: `${it.minutes} phút`, href: `app-lesson.html?course=${p.courseId}&concept=${it.conceptId}` });
  }
  for (const m of bad) out.push({ icon: 'triangle-alert', title: `Tài liệu “${m.title.slice(0, 40)}” xử lý lỗi`, sub: 'Mở Kho học liệu để thử lại', href: 'app-library.html' });
  for (const l of lessons) out.push({ icon: 'check', title: `Quản trị đã xem bài “${l.concept.name}” bạn báo sai`, sub: l.status === 'ready' ? 'Bài được giữ lại' : 'Bài đã thu hồi, mở lại để soạn bài mới', href: `app-lesson.html?course=${l.concept.courseId}&concept=${l.conceptId}` });
  return { items: out };
}
