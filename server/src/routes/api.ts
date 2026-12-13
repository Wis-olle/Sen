// Các route cần đăng nhập. Route mỏng: đọc tham số → gọi service → trả JSON.
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { prisma } from '../db.ts';
import { requireAdmin, requireUser, SESSION_COOKIE, type AuthEnv } from '../auth.ts';
import { fail, initialOf, readJson } from '../http.ts';
import { listCourses } from '../services/courses.ts';
import { getDiagnostic, submitDiagnostic } from '../services/diagnostic.ts';
import { getJob } from '../services/jobs.ts';
import { answerLesson, lessonView, rateLesson, startLesson } from '../services/lessons.ts';
import { deleteMaterial, listMaterials, retryMaterial, uploadMaterial } from '../services/materials.ts';
import { addConcept, courseMap, deleteConcept, mergeConcept, renameConcept, togglePrereq } from '../services/map.ts';
import { changeExamDate, planScreen } from '../services/plan.ts';
import { askTutor, toggleMemory, tutorContext } from '../services/tutor.ts';
import { getPractice, notifications, progress, search, submitPractice } from '../services/practice.ts';
import { addCourse, changePassword, deleteAccount, exportData, removeCourse, updateCourse, updateProfile } from '../services/account.ts';
import { config, costs, flagged, listModels, listUsers, promptTargets, promptTest, resetPassword, resolveFlag, setUserStatus } from '../services/admin.ts';
import { updateSettings } from '../services/settings.ts';
import { resetDemo } from '../services/demo.ts';

export const api = new Hono<AuthEnv>();
api.use('*', requireUser);

const studentOf = (c: { get(k: 'user'): AuthEnv['Variables']['user'] }) => {
  const s = c.get('user').student;
  if (!s) throw fail(403, 'FORBIDDEN', 'Tài khoản quản trị không có hồ sơ sinh viên');
  return s;
};

api.get('/me', async (c) => {
  const user = c.get('user');
  const s = user.student;
  if (!s) return c.json({ id: user.id, fullName: 'Quản trị', initial: 'Q', role: user.role, email: user.email });
  // môn đang xem mặc định: có bản đồ, kỳ thi gần nhất chưa qua; chưa môn nào có bản đồ thì môn đầu tiên
  const enrs = await prisma.enrollment.findMany({ where: { studentId: s.id }, include: { course: { include: { _count: { select: { concepts: true } } } } } });
  const rank = (e: (typeof enrs)[number]) => (e.course._count.concepts ? 0 : 1e15) + (e.examDate ? (e.examDate.getTime() > Date.now() ? e.examDate.getTime() : 9e14) : 8e14);
  const active = enrs.sort((a, b) => rank(a) - rank(b))[0];
  return c.json({
    id: s.id, fullName: s.fullName, initial: initialOf(s.fullName), studentCode: s.studentCode, major: s.major, cohort: s.cohort,
    email: user.email, freeSlots: s.freeSlots, goal: s.goal, preferredFormat: s.preferredFormat, sessionMinutes: s.sessionMinutes, role: user.role, avatar: s.avatar || s.id, avatarBg: s.avatarBg,
    activeCourseId: active?.courseId ?? null, term: active?.course.term ?? null,
  });
});

api.patch('/me', async (c) => c.json(await updateProfile(studentOf(c), await readJson(c))));
api.post('/me/password', async (c) => c.json(await changePassword(c.get('user'), await readJson(c), getCookie(c, SESSION_COOKIE))));
api.get('/me/export', async (c) => c.json(await exportData(studentOf(c).id), 200, { 'content-disposition': 'attachment; filename="sen-du-lieu.json"' }));
api.post('/me/delete', async (c) => { await deleteAccount(c.get('user'), (await readJson(c)).password); return c.body(null, 204); });

api.get('/courses', async (c) => c.json({ courses: await listCourses(studentOf(c)) }));
api.post('/courses', async (c) => c.json(await addCourse(studentOf(c), await readJson(c)), 201));
api.patch('/courses/:courseId', async (c) => c.json(await updateCourse(studentOf(c), c.req.param('courseId'), await readJson(c))));
api.delete('/courses/:courseId', async (c) => c.json(await removeCourse(studentOf(c), c.req.param('courseId'))));

api.get('/courses/:courseId/diagnostic', async (c) => {
  const r = await getDiagnostic(studentOf(c), c.req.param('courseId'), c.req.query('regenerate') === '1');
  return c.json(r.body, r.status);
});

api.post('/diagnostic/:id/submit', async (c) => {
  const body = await readJson(c);
  return c.json(await submitDiagnostic(studentOf(c), c.req.param('id'), body.answers));
});

api.post('/lessons', async (c) => {
  const body = await readJson(c);
  if (typeof body.courseId !== 'string' || typeof body.conceptId !== 'string') throw fail(400, 'VALIDATION_ERROR', 'Cần courseId và conceptId');
  const r = await startLesson(studentOf(c), body.courseId, body.conceptId, body.fresh === true);
  return c.json(r.body, r.status);
});

api.get('/jobs/:id', async (c) => {
  const job = await getJob(c.req.param('id'), c.get('user').student?.id ?? null);
  if (!job) throw fail(404, 'NOT_FOUND', 'Không có việc nền này');
  return c.json(job);
});

api.get('/lessons/:id', async (c) => c.json(await lessonView(studentOf(c), c.req.param('id'))));

api.post('/lessons/:id/answers', async (c) => {
  const body = await readJson(c);
  return c.json(await answerLesson(studentOf(c), c.req.param('id'), body.answers));
});

api.get('/materials', async (c) => c.json({ materials: await listMaterials(studentOf(c).id) }));

api.post('/materials', async (c) => c.json(await uploadMaterial(studentOf(c), await readJson(c)), 202));

api.post('/materials/:id/retry', async (c) => c.json(await retryMaterial(studentOf(c).id, c.req.param('id')), 202));
api.delete('/materials/:id', async (c) => c.json(await deleteMaterial(studentOf(c).id, c.req.param('id'))));

api.get('/courses/:courseId/map', async (c) => c.json(await courseMap(studentOf(c).id, c.req.param('courseId'))));
api.post('/courses/:courseId/concepts', async (c) => c.json(await addConcept(studentOf(c).id, c.req.param('courseId'), await readJson(c)), 201));
api.post('/concepts/:id/prereqs', async (c) => c.json(await togglePrereq(studentOf(c).id, c.req.param('id'), (await readJson(c)).prereqId)));
api.post('/concepts/:id/merge', async (c) => c.json(await mergeConcept(studentOf(c).id, c.req.param('id'), (await readJson(c)).intoId)));
api.patch('/concepts/:id', async (c) => c.json(await renameConcept(studentOf(c).id, c.req.param('id'), await readJson(c))));
api.delete('/concepts/:id', async (c) => c.json(await deleteConcept(studentOf(c).id, c.req.param('id'))));

api.get('/courses/:courseId/plan', async (c) => c.json(await planScreen(studentOf(c), c.req.param('courseId'))));
api.post('/courses/:courseId/exam', async (c) => c.json(await changeExamDate(studentOf(c), c.req.param('courseId'), (await readJson(c)).examDate)));

api.get('/courses/:courseId/tutor', async (c) => c.json(await tutorContext(studentOf(c).id, c.req.param('courseId'))));
api.post('/courses/:courseId/tutor', async (c) => {
  const body = await readJson(c);
  return c.json(await askTutor(studentOf(c).id, c.req.param('courseId'), body.message, body.history, body.materialIds));
});
api.patch('/memories/:id', async (c) => c.json(await toggleMemory(studentOf(c).id, c.req.param('id'), (await readJson(c)).active)));

api.post('/courses/:courseId/practice', async (c) => {
  const body = await readJson(c);
  return c.json(await getPractice(studentOf(c), c.req.param('courseId'), { conceptId: typeof body.conceptId === 'string' ? body.conceptId : undefined, fresh: body.fresh === true }));
});
api.post('/courses/:courseId/practice/answers', async (c) => c.json(await submitPractice(studentOf(c), c.req.param('courseId'), (await readJson(c)).answers)));
api.get('/courses/:courseId/progress', async (c) => c.json(await progress(studentOf(c), c.req.param('courseId'))));
api.get('/search', async (c) => c.json(await search(studentOf(c).id, c.req.query('q') ?? '')));
api.get('/notifications', async (c) => c.json(await notifications(studentOf(c).id)));

api.use('/admin/*', requireAdmin);
api.get('/admin/costs', async (c) => c.json(await costs(c.req.query('range') ?? 'today')));
api.get('/admin/users', async (c) => c.json(await listUsers()));
api.patch('/admin/users/:id', async (c) => c.json(await setUserStatus(c.req.param('id'), (await readJson(c)).status)));
api.post('/admin/users/:id/reset-password', async (c) => c.json(await resetPassword(c.req.param('id'))));
api.post('/admin/reset-demo', async (c) => c.json(await resetDemo()));
api.get('/admin/config', async (c) => c.json(await config()));
api.patch('/admin/config', async (c) => c.json({ settings: await updateSettings(await readJson(c)) }));
api.get('/admin/models', async (c) => c.json(await listModels()));
api.get('/admin/flagged', async (c) => c.json(await flagged()));
api.post('/admin/flagged/:id', async (c) => c.json(await resolveFlag(c.req.param('id'), (await readJson(c)).action)));
api.get('/admin/prompt-test', async (c) => c.json(await promptTargets()));
api.post('/admin/prompt-test', async (c) => c.json(await promptTest(await readJson(c)), 202));

api.post('/lessons/:id/rating', async (c) => {
  const body = await readJson(c);
  return c.json(await rateLesson(studentOf(c), c.req.param('id'), body.rating));
});
