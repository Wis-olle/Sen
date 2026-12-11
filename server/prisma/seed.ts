// Dữ liệu ban đầu: tài khoản quản trị + hai sinh viên mẫu. Chạy lại an toàn: sinh viên mẫu đã có thì không đụng vào.
// Bình được seed là "đã làm bài chẩn đoán" bằng cách gọi đúng service thật → Mastery, Memory, kế hoạch đều do thuật toán tính.
import { prisma, tursoUrl } from '../src/db.ts';
import { demoEnabled, hashPassword } from '../src/auth.ts';
import { fmtDM } from '../src/http.ts';
import { checkGrounding } from '../src/domain/grounding.ts';
import { saveLessonDoc } from '../src/ai/lesson.ts';
import { submitDiagnostic } from '../src/services/diagnostic.ts';
import { ADMIN, CHUNKS, CONCEPTS, COURSES, DEMO_ANSWERS, DIAG_ITEMS, EDGES, ENROLLMENTS, LESSONS, MATERIALS, MEMORIES_AN, PASSWORD_DEFAULT, STUDENTS } from './seed-data.ts';

const at = (iso: string) => new Date(`${iso}T07:00:00+07:00`);
// Mốc thời gian TƯƠNG ĐỐI: Bình luôn "làm bài hôm qua", mức thành thạo chưa kịp suy giảm
const daysAgo = (n: number, hour = 20) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(hour, 30, 0, 0); return d; };

/** Trên mạng: bắt buộc ADMIN_EMAIL + ADMIN_PASSWORD, không bao giờ dùng mật khẩu mặc định nằm trong mã nguồn công khai. */
export async function seedAdmin() {
  const online = Boolean(tursoUrl);
  const email = (process.env.ADMIN_EMAIL || (online ? '' : ADMIN.email)).toLowerCase();
  const password = process.env.ADMIN_PASSWORD || (online ? '' : PASSWORD_DEFAULT);
  if (!email || password.length < 8) return console.warn('Bỏ qua tài khoản quản trị: cần ADMIN_EMAIL và ADMIN_PASSWORD (từ 8 ký tự)');
  const passwordHash = hashPassword(password);
  await prisma.user.upsert({ where: { email }, update: { passwordHash, role: 'admin', status: 'active' }, create: { email, passwordHash, role: 'admin' } });
}

export async function seedDemo() {
  const passwordHash = hashPassword(process.env.SEED_PASSWORD || PASSWORD_DEFAULT);
  for (const { userId, email, ...s } of STUDENTS) await prisma.user.create({ data: { id: userId, email, passwordHash, role: 'student', student: { create: s } } });
  await prisma.course.createMany({ data: COURSES.map(({ examDate, examRoom, ...c }) => c) });
  await prisma.enrollment.createMany({ data: ENROLLMENTS.map(([studentId, courseId]) => {
    const c = COURSES.find((x) => x.id === courseId)!;
    return { studentId, courseId, examDate: c.examDate ? at(c.examDate) : null, examRoom: c.examRoom, chunkSeq: courseId.startsWith('c-lang') ? CHUNKS.length : 0 };
  }) });
  await prisma.material.createMany({ data: MATERIALS.map(({ path, ...m }) => ({ ...m, createdAt: daysAgo(2, 9) })) });

  // Hai bản môn Lập trình C giống nhau: của An (id gốc) và của Bình (tiền tố b_)
  for (const { courseId, materialId, pre, studentId, dgId, qPre } of [
    { courseId: 'c-lang', materialId: 'm_clang', pre: '', studentId: 'st_an', dgId: 'dg_an_clang_1', qPre: 'q_dg' },
    { courseId: 'c-lang-b', materialId: 'm_clang_b', pre: 'b_', studentId: 'st_binh', dgId: 'dg_binh_clang_1', qPre: 'q_dg_b' },
  ]) {
    await prisma.concept.createMany({ data: CONCEPTS.map((c) => ({ ...c, id: pre + c.id, courseId, materialId })) });
    await prisma.conceptPrereq.createMany({ data: EDGES.map(([conceptId, prereqId]) => ({ conceptId: pre + conceptId, prereqId: pre + prereqId })) });
    await prisma.chunk.createMany({ data: CHUNKS.map(({ concepts, ...ch }) => ({ id: `${materialId}_${ch.code}`, materialId, ...ch })) });
    await prisma.conceptChunk.createMany({ data: CHUNKS.flatMap((ch) => ch.concepts.map((id) => ({ conceptId: pre + id, chunkId: `${materialId}_${ch.code}` }))) });
    // Đề chẩn đoán: An mở (làm sống khi trình bày), Bình cũng mở rồi nộp ngay bên dưới
    await prisma.diagnostic.create({ data: { id: dgId, studentId, courseId, status: 'ready', demoAnswers: DEMO_ANSWERS[studentId], createdAt: daysAgo(1, 9) } });
    await prisma.quizItem.createMany({ data: DIAG_ITEMS.map((q) => ({ id: `${qPre}_${String(q.ord).padStart(2, '0')}`, diagnosticId: dgId, conceptId: pre + q.conceptId, ord: q.ord, kind: 'mcq', question: q.question, options: q.options, answer: String(q.answer), explanation: q.explanation, misconception: q.misconception ?? null, sources: q.sources, difficulty: q.difficulty })) });
  }

  await prisma.memory.createMany({ data: MEMORIES_AN.map((m) => ({ ...m, evidence: m.evidence.replace('{{date}}', fmtDM(daysAgo(3))), createdAt: daysAgo(3) })) });

  const binh = await prisma.student.findUniqueOrThrow({ where: { id: 'st_binh' } });
  const diag = await prisma.diagnostic.findUniqueOrThrow({ where: { id: 'dg_binh_clang_1' }, include: { items: { orderBy: { ord: 'asc' } } } });
  await submitDiagnostic(binh, diag.id, diag.items.map((q, i) => ({ quizItemId: q.id, optionIndex: DEMO_ANSWERS.st_binh[i], seconds: 30 })), daysAgo(1));

  // Bài học soạn sẵn để trình bày được cả khi AI nghỉ. Qua đúng cổng bám nguồn như bài sinh thật.
  for (const l of LESSONS) {
    const g = checkGrounding(l.doc, CHUNKS.map((c) => c.code), { hasMisconception: false, sessionMinutes: l.doc.estimatedMinutes ?? 30 });
    if (!g.ok) throw new Error(`Bài seed ${l.id} không qua cổng bám nguồn: ${g.problems.join('; ')}`);
    await prisma.lesson.create({ data: { id: l.id, studentId: l.studentId, conceptId: l.conceptId, status: 'pending', createdAt: daysAgo(1, 21) } });
    await saveLessonDoc(l.id, l.doc, { grounding: { ok: true, citationCount: g.citationCount }, codes: g.codes, model: 'seed', promptVersion: 'lesson-v1' });
  }
}

export async function seed() {
  await seedAdmin();
  if (demoEnabled() && !(await prisma.user.findUnique({ where: { id: STUDENTS[0].userId } }))) await seedDemo();
}

if (import.meta.main) {
  await seed();
  console.log(`Seed xong: ${demoEnabled() ? STUDENTS.map((s) => s.email).join(', ') : '(không tài khoản mẫu)'}`);
  await prisma.$disconnect();
}
