// Tài khoản, hồ sơ học tập và môn học của sinh viên.
import { prisma } from '../db.ts';
import { createSession, DEMO_EMAILS, hashPassword, verifyPassword } from '../auth.ts';
import { daysBetween } from '../domain/planner.ts';
import { fail, shortId } from '../http.ts';
import { recomputeAll, recomputePlan, latestPlan } from './diagnostic.ts';
import { assertUnder, bump, clearLimit } from './ratelimit.ts';
import { getSettings } from './settings.ts';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const FORMATS = ['reading', 'example', 'exercise'];
const MIN15 = 15 * 60;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const checkPassword = (v: unknown) => {
  if (typeof v !== 'string' || v.length < 8 || v.length > 128) throw fail(400, 'VALIDATION_ERROR', 'Mật khẩu cần 8–128 ký tự');
  return v;
};

export async function login(email: unknown, password: unknown, ip: string) {
  const mail = text(email, 120).toLowerCase();
  if (!mail || typeof password !== 'string' || !password) throw fail(400, 'VALIDATION_ERROR', 'Nhập email và mật khẩu');
  // khóa theo (IP, email): kẻ dò mật khẩu bị chặn mà chủ tài khoản ở IP khác vẫn vào được
  const key = `login:${ip}:${mail}`;
  await assertUnder(key, 8);
  const user = await prisma.user.findUnique({ where: { email: mail }, include: { student: true } });
  const ok = user && verifyPassword(password.slice(0, 128), user.passwordHash);
  if (!ok) { await bump(key, MIN15); throw fail(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.'); }
  if (user.status !== 'active') throw fail(403, 'LOCKED', 'Tài khoản đang bị khóa, liên hệ quản trị.');
  await clearLimit(key);
  return { user, sid: await createSession(user.id) };
}

export async function register(body: Record<string, any>, ip: string) {
  if (!(await getSettings()).allowRegister) throw fail(403, 'FORBIDDEN', 'Hệ thống đang tạm dừng nhận đăng ký mới');
  const key = `register:${ip}`;
  await assertUnder(key, 10);
  const email = text(body.email, 120).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw fail(400, 'VALIDATION_ERROR', 'Email không hợp lệ');
  const password = checkPassword(body.password);
  const fullName = text(body.fullName, 80);
  if (fullName.length < 2) throw fail(400, 'VALIDATION_ERROR', 'Nhập họ và tên');
  const code = text(body.studentCode, 30);
  if (await prisma.user.findUnique({ where: { email } })) throw fail(409, 'CONFLICT', 'Email này đã có tài khoản');
  if (code && (await prisma.student.findUnique({ where: { studentCode: code } }))) throw fail(409, 'CONFLICT', 'Mã sinh viên này đã được dùng');
  await bump(key, 3600);
  const user = await prisma.user.create({
    data: {
      id: shortId('us'), email, passwordHash: hashPassword(password), role: 'student',
      student: { create: {
        id: shortId('st'), fullName, studentCode: code || shortId('SV', 6).toUpperCase(), major: text(body.major, 80) || 'Chưa khai báo', cohort: text(body.cohort, 20),
        goal: 'Qua môn, hiểu chắc phần cơ bản', preferredFormat: 'example', sessionMinutes: 30,
        freeSlots: { mon: ['20:00-22:00'], tue: ['20:00-22:00'], wed: ['20:00-22:00'], thu: ['20:00-22:00'], fri: ['20:00-22:00'] },
      } },
    },
    include: { student: true },
  });
  return { user, sid: await createSession(user.id) };
}

export async function changePassword(user: { id: string; email: string; passwordHash: string }, body: Record<string, any>, keepSid: string | undefined) {
  if (DEMO_EMAILS.includes(user.email)) throw fail(403, 'FORBIDDEN', 'Tài khoản demo dùng chung nên không đổi mật khẩu được');
  const key = `pw:${user.id}`;
  await assertUnder(key, 8);
  if (typeof body.current !== 'string' || !verifyPassword(body.current, user.passwordHash)) { await bump(key, MIN15); throw fail(400, 'VALIDATION_ERROR', 'Mật khẩu hiện tại không đúng'); }
  const next = checkPassword(body.next);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: hashPassword(next) } }),
    prisma.session.deleteMany({ where: { userId: user.id, NOT: { id: keepSid ?? '' } } }), // đăng xuất các thiết bị khác
  ]);
  return { ok: true, message: 'Đã đổi mật khẩu, các thiết bị khác bị đăng xuất' };
}

type StudentRow = { id: string; sessionMinutes: number; freeSlots: unknown };

export async function updateProfile(student: StudentRow, body: Record<string, any>) {
  const data: Record<string, any> = {};
  for (const [k, max] of [['fullName', 80], ['major', 80], ['cohort', 20], ['goal', 200]] as const) if (body[k] !== undefined) data[k] = text(body[k], max);
  if (data.fullName !== undefined && data.fullName.length < 2) throw fail(400, 'VALIDATION_ERROR', 'Nhập họ và tên');
  if (body.avatar !== undefined) {
    if (typeof body.avatar !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(body.avatar)) throw fail(400, "VALIDATION_ERROR", "Ảnh đại diện không hợp lệ");
    data.avatar = body.avatar;
  }
  if (body.avatarBg !== undefined) {
    if (!['sky', 'mint', 'peach', 'lav', 'amber', 'sun'].includes(body.avatarBg)) throw fail(400, "VALIDATION_ERROR", "Màu nền không hợp lệ");
    data.avatarBg = body.avatarBg;
  }
  if (body.preferredFormat !== undefined) {
    if (!FORMATS.includes(body.preferredFormat)) throw fail(400, 'VALIDATION_ERROR', 'Cách học không hợp lệ');
    data.preferredFormat = body.preferredFormat;
  }
  if (body.sessionMinutes !== undefined) {
    const n = Math.round(Number(body.sessionMinutes));
    if (!(n >= 15 && n <= 90)) throw fail(400, 'VALIDATION_ERROR', 'Mỗi buổi từ 15 đến 90 phút');
    data.sessionMinutes = n;
  }
  if (body.freeSlots !== undefined) {
    const out: Record<string, string[]> = {};
    for (const d of DAYS) {
      const slots = Array.isArray(body.freeSlots?.[d]) ? body.freeSlots[d].filter((s: unknown) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(s)).slice(0, 3).sort() : [];
      if (slots.length) out[d] = slots;
    }
    if (!Object.keys(out).length) throw fail(400, 'VALIDATION_ERROR', 'Chọn ít nhất một khung giờ rảnh để hệ thống xếp lịch');
    data.freeSlots = out;
  }
  const s = await prisma.student.update({ where: { id: student.id }, data });
  if (data.freeSlots !== undefined || data.sessionMinutes !== undefined) await recomputeAll(s, 'Bạn đổi giờ rảnh hoặc thời lượng buổi học nên lịch được xếp lại');
  return { ok: true, message: 'Đã lưu hồ sơ' };
}

function examOf(v: unknown): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(`${v}T07:00:00+07:00`);
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime())) throw fail(400, 'VALIDATION_ERROR', 'Ngày thi không hợp lệ');
  return d;
}

export async function addCourse(student: StudentRow, body: Record<string, any>) {
  const name = text(body.name, 100);
  if (!name) throw fail(400, 'VALIDATION_ERROR', 'Nhập tên môn học');
  const examDate = examOf(body.examDate);
  if (examDate && daysBetween(new Date(), examDate) <= 0) throw fail(400, 'VALIDATION_ERROR', 'Ngày thi phải ở tương lai');
  if ((await prisma.enrollment.count({ where: { studentId: student.id } })) >= 20) throw fail(400, 'VALIDATION_ERROR', 'Mỗi tài khoản tối đa 20 môn');
  const id = shortId('c');
  await prisma.course.create({
    data: { id, name, code: text(body.code, 20), lecturer: text(body.lecturer, 80) || null, term: text(body.term, 20) || null, enrollments: { create: [{ studentId: student.id, examDate: examDate ?? null, examRoom: text(body.examRoom, 30) || null }] } },
  });
  return { id, name };
}

export async function updateCourse(student: StudentRow, courseId: string, body: Record<string, any>) {
  const where = { studentId_courseId: { studentId: student.id, courseId } };
  const enr = await prisma.enrollment.findUnique({ where });
  if (!enr) throw fail(404, 'NOT_FOUND', 'Không tìm thấy môn học của bạn');
  const c: Record<string, any> = {};
  if (body.name !== undefined) { c.name = text(body.name, 100); if (!c.name) throw fail(400, 'VALIDATION_ERROR', 'Nhập tên môn học'); }
  if (body.code !== undefined) c.code = text(body.code, 20);
  if (body.lecturer !== undefined) c.lecturer = text(body.lecturer, 80) || null;
  const examDate = examOf(body.examDate);
  const moved = examDate !== undefined && examDate?.getTime() !== enr.examDate?.getTime();
  if (moved && examDate && daysBetween(new Date(), examDate) <= 0) throw fail(400, 'VALIDATION_ERROR', 'Ngày thi phải ở tương lai');
  await prisma.$transaction([
    prisma.course.update({ where: { id: courseId }, data: c }),
    prisma.enrollment.update({ where, data: { ...(examDate !== undefined ? { examDate } : {}), ...(body.examRoom !== undefined ? { examRoom: text(body.examRoom, 30) || null } : {}) } }),
  ]);
  if (moved && (await latestPlan(student.id, courseId))) await recomputePlan(student, courseId, null);
  return { ok: true, message: 'Đã lưu môn học' };
}

export async function removeCourse(student: StudentRow, courseId: string) {
  const { count } = await prisma.course.deleteMany({ where: { id: courseId, enrollments: { some: { studentId: student.id } } } });
  if (!count) throw fail(404, 'NOT_FOUND', 'Không tìm thấy môn học của bạn');
  return { ok: true };
}

/** Xóa hẳn tài khoản và mọi dữ liệu học tập. */
export async function deleteAccount(user: { id: string; email: string; passwordHash: string; student: { id: string } | null }, password: unknown) {
  if (DEMO_EMAILS.includes(user.email)) throw fail(403, 'FORBIDDEN', 'Không xóa được tài khoản demo');
  if (!user.student) throw fail(403, 'FORBIDDEN', 'Không xóa được tài khoản quản trị');
  if (typeof password !== 'string' || !verifyPassword(password, user.passwordHash)) throw fail(400, 'VALIDATION_ERROR', 'Mật khẩu không đúng');
  await prisma.course.deleteMany({ where: { enrollments: { some: { studentId: user.student.id } } } });
  await prisma.user.delete({ where: { id: user.id } });
}

/** Toàn bộ dữ liệu của sinh viên, tải về dạng JSON. */
export async function exportData(studentId: string) {
  const [student, masteries, memories, lessons, attempts] = await Promise.all([
    prisma.student.findUniqueOrThrow({ where: { id: studentId }, include: { enrollments: { include: { course: true } }, materials: { select: { title: true, kind: true, createdAt: true } } } }),
    prisma.mastery.findMany({ where: { studentId }, include: { concept: { select: { name: true } } } }),
    prisma.memory.findMany({ where: { studentId } }),
    prisma.lesson.findMany({ where: { studentId }, select: { createdAt: true, status: true, rating: true, content: true, concept: { select: { name: true } } } }),
    prisma.attempt.findMany({ where: { studentId }, select: { at: true, correct: true, answer: true, quizItem: { select: { question: true } } } }),
  ]);
  return { exportedAt: new Date().toISOString(), student, masteries, memories, lessons, attempts };
}
