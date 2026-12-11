// Test tích hợp trọn luồng demo: đăng nhập → chọn môn → chẩn đoán → bài học → trả lời → đánh giá (hợp đồng §4.2).
// DB SQLite tạm, seed thật, gọi qua app.request. Chạy: npm test
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbFile = join(tmpdir(), `sen-flow-${process.pid}.db`).replace(/\\/g, '/');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.SEED_PASSWORD = 'demo1234';
process.env.GEMINI_API_KEY = ''; // không gọi AI thật trong test → nhánh "chưa có khóa" phải trả lỗi sạch
execSync('npx prisma db push', { env: process.env, stdio: 'ignore' });

const { app } = await import('./app.ts');
const { seed } = await import('../prisma/seed.ts');
const { prisma } = await import('./db.ts');

before(() => seed());
after(async () => { await prisma.$disconnect(); rmSync(dbFile, { force: true }); });

const call = async (path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) => {
  const res = await app.request(path, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: { 'content-type': 'application/json', ...(init.cookie ? { cookie: init.cookie } : {}) },
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
};
const login = async (email: string) => {
  const r = await call('/api/auth/login', { body: { email, password: 'demo1234' } });
  assert.equal(r.status, 200);
  return r.cookie!;
};

test('luồng An: 4 bước đi thông, mọi số liệu đến từ CSDL và thuật toán', async () => {
  const cookie = await login('an@sv.utt.edu.vn');

  const me = await call('/api/me', { cookie });
  assert.equal(me.body.studentCode, 'UTT-CN-01');
  assert.equal(me.body.initial, 'A');
  assert.equal(me.body.activeCourseId, 'c-lang');

  const courses = await call('/api/courses', { cookie });
  assert.equal(courses.body.courses.length, 3);
  const [c1, c2, c3] = courses.body.courses;
  assert.deepEqual([c1.id, c1.status, c1.conceptCount, c1.next.action], ['c-lang', 'ready', 8, 'diagnostic']);
  assert.deepEqual([c2.id, c2.status], ['c-math', 'empty']);
  assert.deepEqual([c3.id, c3.status, c3.examDate], ['c-net', 'empty', null]);

  const dg = await call('/api/courses/c-lang/diagnostic', { cookie });
  assert.equal(dg.status, 200);
  assert.equal(dg.body.status, 'open');
  assert.equal(dg.body.items.length, 10);
  assert.equal(dg.body.items[0].answer, undefined, 'không lộ đáp án');
  assert.equal(dg.body.demoAnswers.length, 10);
  const again = await call('/api/courses/c-lang/diagnostic', { cookie });
  assert.equal(again.body.id, dg.body.id, 'idempotent');

  const bad = await call(`/api/diagnostic/${dg.body.id}/submit`, { cookie, body: { answers: [{ quizItemId: 'q_dg_01', optionIndex: 0 }] } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');

  const answers = dg.body.items.map((q: { id: string }, i: number) => ({ quizItemId: q.id, optionIndex: dg.body.demoAnswers[i], seconds: 20 }));
  const res = await call(`/api/diagnostic/${dg.body.id}/submit`, { cookie, body: { answers } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.correct, 3);
  assert.equal(res.body.total, 10);
  assert.equal(res.body.mastery.length, 8);
  assert.ok(res.body.mastery.every((m: { score: number }) => m.score < 60), 'An: cả 8 dưới ngưỡng');
  assert.equal(res.body.weakCount, 8);
  assert.equal(res.body.memoriesCreated.length, 2, 'sai câu 4 và 6 → hai misconception');
  assert.equal(res.body.plan.version, 1);
  assert.ok(res.body.plan.itemCount >= 7);
  assert.match(res.body.plan.reason, /thi sau \d+ ngày|chẩn đoán/);
  assert.equal(res.body.nextLesson.conceptId, 'c3', 'bài đầu: khái niệm Yếu đứng trước trong tô-pô (Câu lệnh điều kiện), Biến/Toán tử chỉ Cần ôn');
  const twice = await call(`/api/diagnostic/${dg.body.id}/submit`, { cookie, body: { answers } });
  assert.equal(twice.status, 409);
  assert.equal(twice.body.error.code, 'ALREADY_SUBMITTED');
  assert.equal(twice.body.result.correct, 3);

  const after1 = await call('/api/courses', { cookie });
  assert.equal(after1.body.courses[0].status, 'studying');
  assert.equal(after1.body.courses[0].next.action, 'lesson');

  const start = await call('/api/lessons', { cookie, body: { courseId: 'c-lang', conceptId: 'c4' } });
  assert.equal(start.status, 200, 'bài seed → 200 ngay');
  assert.equal(start.body.lessonId, 'les_an_c4');

  const les = await call('/api/lessons/les_an_c4', { cookie });
  assert.equal(les.status, 200, JSON.stringify(les.body));
  assert.equal(les.body.conceptName, 'Vòng lặp');
  const keys = les.body.sections.map((s: { key: string }) => s.key);
  assert.deepEqual(keys, ['goal', 'prereq', 'explain', 'example', 'mistakes', 'outside']);
  const mistakes = les.body.sections.find((s: { key: string }) => s.key === 'mistakes');
  assert.equal(mistakes.blocks.filter((b: { type: string }) => b.type === 'memory').length, 3, '2 misconception mới + 1 cách hiểu tốt');
  const explain = les.body.sections.find((s: { key: string }) => s.key === 'explain');
  assert.deepEqual(explain.blocks[0].cite.code, 'D4');
  assert.equal(explain.blocks[0].cite.page, 23);
  assert.match(explain.blocks[0].cite.doc, /Giáo trình Ngôn ngữ lập trình C · Chương 2/);
  assert.match(les.body.sections[1].tag, /bạn đang \d+\/100/);
  assert.equal(les.body.quiz.length, 3);
  assert.equal(les.body.quiz[0].answer, 1);
  assert.ok(les.body.sources.length >= 4);
  assert.ok(les.body.mastery.score < 60);

  const ans = await call('/api/lessons/les_an_c4/answers', { cookie, body: { answers: [{ quizItemId: 'q_les_an_c4_1', optionIndex: 0 }, { quizItemId: 'q_les_an_c4_2', optionIndex: 2 }, { quizItemId: 'q_les_an_c4_3', optionIndex: 0 }] } });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.correct, 2);
  assert.ok(ans.body.mastery.to > ans.body.mastery.from, 'hai câu đúng phải kéo điểm lên');
  assert.equal(ans.body.memoriesChanged[0].action, 'kept', 'sai lại câu i <= n → giữ misconception cũ');
  assert.equal(ans.body.plan.version, 2);
  assert.match(ans.body.toast, /phiên bản 2/);

  const rate = await call('/api/lessons/les_an_c4/rating', { cookie, body: { rating: 'easy' } });
  assert.equal(rate.status, 200);
  assert.match(rate.body.message, /dễ hiểu/);
});

/* ---- Bình: môn c-lang-b, khái niệm tiền tố b_ ---- */
test('luồng Bình: đã nộp từ trước, hồ sơ đối lập, bài không có phần lỗi từng mắc', async () => {
  const cookie = await login('binh@sv.utt.edu.vn');
  const courses = await call('/api/courses', { cookie });
  assert.equal(courses.body.courses.length, 1);
  assert.equal(courses.body.courses[0].status, 'studying');

  const dg = await call('/api/courses/c-lang-b/diagnostic', { cookie });
  assert.equal(dg.body.status, 'submitted');
  assert.equal(dg.body.result.correct, 8);
  const strong = dg.body.result.mastery.filter((m: { score: number }) => m.score >= 60);
  assert.ok(strong.length >= 5, `Bình phải mạnh ở ≥5 khái niệm, được ${strong.length}`);

  const les = await call('/api/lessons/les_binh_c4', { cookie });
  assert.equal(les.status, 200, JSON.stringify(les.body));
  const keys = les.body.sections.map((s: { key: string }) => s.key);
  assert.ok(!keys.includes('mistakes') && !keys.includes('prereq'), 'Bình: không ôn tiên quyết, không có lỗi từng mắc');
  assert.equal(les.body.estimatedMinutes, 60);

  const forbidden = await call('/api/lessons/les_an_c4', { cookie });
  assert.equal(forbidden.status, 403);
});

test('sinh bài mới khi chưa có AI → job kết thúc bằng lỗi sạch, không treo', async () => {
  const cookie = await login('binh@sv.utt.edu.vn');
  const start = await call('/api/lessons', { cookie, body: { courseId: 'c-lang-b', conceptId: 'b_c8' } });
  assert.equal(start.status, 202);
  assert.match(start.body.jobId, /^job_/);
  const waitJob = async (id: string) => {
    for (let i = 0; i < 50; i++) {
      const job = (await call(`/api/jobs/${id}`, { cookie })).body;
      if (job.status === 'done' || job.status === 'error') return job;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('job không kết thúc trong 5 giây');
  };
  const job = await waitJob(start.body.jobId);
  assert.equal(job.status, 'error');
  assert.equal(job.error.code, 'AI_UPSTREAM_ERROR');
  assert.doesNotMatch(job.error.message, /DeepTutor|localhost|Gemini/, 'câu cho sinh viên không mang hướng dẫn cấu hình');
  assert.match(job.error.devHint, /GEMINI_API_KEY/, 'hướng dẫn vận hành nằm ở devHint');
  const again = await call('/api/lessons', { cookie, body: { courseId: 'c-lang-b', conceptId: 'b_c8' } });
  assert.equal(again.status, 202, 'bài hỏng thì cho sinh lại');
  await waitJob(again.body.jobId); // chờ xong để không còn việc nền chạy sau khi xóa DB tạm
  const calls = await prisma.aiCall.count({ where: { ok: false } });
  assert.ok(calls >= 1, 'lần gọi hỏng vẫn được ghi vào AiCall');
});

test('không đăng nhập → 401 UNAUTHENTICATED; admin không có hồ sơ → 403', async () => {
  const anon = await call('/api/courses');
  assert.equal(anon.status, 401);
  assert.equal(anon.body.error.code, 'UNAUTHENTICATED');
  const cookie = await login('admin@utt.edu.vn');
  const me = await call('/api/me', { cookie });
  assert.equal(me.body.role, 'admin');
  assert.equal((await call('/api/courses', { cookie })).status, 403);
});

test('sinh bài: mã nguồn bịa → sinh lại kèm lỗi → đạt; lỗi từng mắc do hệ thống chèn', async () => {
  const { generateLesson, normalizeDoc } = await import('./ai/lesson.ts');
  const seen: Array<string[] | undefined> = [];
  const words = Array(40).fill('chữ').join(' ');
  const fake = {
    name: 'fake',
    async generateLesson(req: any, problems?: string[]) {
      seen.push(problems);
      const cite = problems ? req.codes?.[0] ?? req.chunks[0].code : 'D99';
      const para = { type: 'para', html: words, cite };
      const raw = {
        chapterLabel: 'x', estimatedMinutes: 60,
        sections: [{ key: 'goal', title: 'Mục tiêu', blocks: [{ type: 'list', items: ['a'] }] }, { key: 'prereq', title: 'Ôn', blocks: [para] },
          { key: 'explain', title: 'Giải thích', blocks: Array(16).fill(para) }],
        quiz: [{ question: 'q', options: ['a', 'b'], answer: 0, explanationOk: 'ok', explanationWrong: 'sai', cite, difficulty: 2 }],
      };
      return { doc: normalizeDoc(raw as any, req), model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0 };
    },
  };
  await prisma.memory.create({ data: { id: 'mem_fake', studentId: 'st_binh', conceptId: 'b_c3', kind: 'misconception', text: 'Nhầm = là so sánh' } });
  await prisma.lesson.create({ data: { id: 'les_fake', studentId: 'st_binh', conceptId: 'b_c3', status: 'pending' } });
  await generateLesson('les_fake', 'st_binh', async () => {}, fake);
  assert.equal(seen.length, 2);
  assert.match(seen[1]![0], /D99/, 'lần 2 nhận được lỗi của lần 1');
  const les = await prisma.lesson.findUniqueOrThrow({ where: { id: 'les_fake' } });
  assert.equal(les.status, 'ready');
  const secs = (les.content as any).sections;
  assert.ok(secs.find((s: any) => s.key === 'mistakes')?.blocks.some((b: any) => b.type === 'memory'), 'có misconception → khối memory');
  assert.match(secs.find((s: any) => s.key === 'prereq').tag, /^bạn đang \{\{b_c\d\}\}\/100$/);
});

test('bản đồ, kế hoạch, trợ giảng, quản trị: số liệu đến từ CSDL', async () => {
  const cookie = await login('binh@sv.utt.edu.vn');
  const map = await call('/api/courses/c-lang-b/map', { cookie });
  assert.equal(map.status, 200);
  assert.equal(map.body.concepts.length, 8);
  const c4 = map.body.concepts.find((c: any) => c.id === 'b_c4');
  assert.deepEqual(c4.prereqs, ['b_c3']);
  assert.ok(c4.assessed && c4.sources.some((s: any) => s.code === 'D4'));

  const ren = await call('/api/concepts/b_c7', { cookie, method: 'PATCH', body: { name: 'Xâu ký tự' } });
  assert.equal(ren.body.source, 'human');
  assert.equal((await call('/api/concepts/b_c7', { cookie, method: 'PATCH', body: {} })).status, 400);

  const plan = await call('/api/courses/c-lang-b/plan', { cookie });
  assert.equal(plan.status, 200);
  assert.ok(plan.body.version >= 1 && plan.body.reason);
  assert.equal(plan.body.weeks.length, 2);
  assert.ok(plan.body.items.every((i: any) => i.week >= 0 && i.week <= 1 && i.day >= 0 && i.day <= 6));
  const future = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
  const ex = await call('/api/courses/c-lang-b/exam', { cookie, body: { examDate: future } });
  assert.equal(ex.body.version, plan.body.version + 1);
  const plan2 = await call('/api/courses/c-lang-b/plan', { cookie });
  assert.match(plan2.body.reason, /^Ngày thi đổi sang/);
  assert.equal(plan2.body.examDate, future);
  assert.equal((await call('/api/courses/c-lang-b/exam', { cookie, body: { examDate: '2020-01-01' } })).status, 400);

  const ctx = await call('/api/courses/c-lang-b/tutor', { cookie });
  assert.equal(ctx.status, 200);
  assert.ok(ctx.body.suggestions.length >= 2);
  const mem = await prisma.memory.create({ data: { id: 'mem_t', studentId: 'st_binh', conceptId: 'b_c4', kind: 'misconception', text: 'x' } });
  assert.equal((await call(`/api/memories/${mem.id}`, { cookie, method: 'PATCH', body: { active: false } })).body.active, false);
  assert.equal((await call('/api/courses/c-lang-b/tutor', { cookie, body: { message: '' } })).status, 400);

  assert.equal((await call('/api/concepts/b_c8', { cookie, method: 'DELETE' })).status, 200);
  const map2 = await call('/api/courses/c-lang-b/map', { cookie });
  assert.equal(map2.body.concepts.length, 7);

  assert.equal((await call('/api/admin/costs', { cookie })).status, 403);
  const admin = await login('admin@utt.edu.vn');
  const costs = await call('/api/admin/costs?range=7d', { cookie: admin });
  assert.equal(costs.status, 200);
  assert.equal(costs.body.days.length, 7);
  assert.ok(Array.isArray(costs.body.rows));
});

test('trợ giảng: tìm đoạn theo từ khóa câu hỏi', async () => {
  const { rankChunks } = await import('./services/tutor.ts');
  const chunks = [{ text: 'Câu lệnh for gồm ba thành phần', title: null }, { text: 'Con trỏ chứa địa chỉ', title: 'Con trỏ' }, { text: 'Mảng chỉ số từ 0', title: null }];
  assert.equal(rankChunks('vòng for có mấy thành phần?', chunks)[0], chunks[0]);
  assert.equal(rankChunks('con trỏ là gì', chunks)[0], chunks[1]);
  assert.equal(rankChunks('là gì', chunks).length, 0);
});

test('chuẩn hoá bài AI: chữ đặt sai trường vẫn giữ, khối rỗng bị bỏ', async () => {
  const { normalizeDoc } = await import('./ai/lesson.ts');
  const req: any = { prereqs: [], memories: [] };
  const doc = normalizeDoc({ sections: [{ key: 'explain', title: 'x', blocks: [
    { type: 'para', items: ['chữ trong items'], cite: 'D1' }, { type: 'para', html: '', cite: 'D1' }, { type: 'table', headers: ['a'], rows: [] }, { type: 'list', html: 'một ý' },
  ] }], quiz: [] } as any, req);
  const b = doc.sections[0].blocks as any[];
  assert.equal(b.length, 2);
  assert.equal(b[0].html, 'chữ trong items');
  assert.deepEqual(b[1].items, ['một ý']);
});

/* ---------- các lỗi vận hành đã gặp ---------- */
const fresh = async (email: string) => (await call('/api/auth/register', { body: { email, password: 'matkhau-dai', fullName: 'Lê Văn Thử' } })).cookie!;
const giveCourse = async (cookie: string, n = 1) => {
  const { body: c } = await call('/api/courses', { cookie, body: { name: 'Môn ' + n } });
  const st = await prisma.enrollment.findFirstOrThrow({ where: { courseId: c.id } });
  return { courseId: c.id as string, studentId: st.studentId };
};
const giveConcepts = async (courseId: string, studentId: string) => {
  await prisma.material.create({ data: { id: 'm_' + courseId, studentId, courseId, title: 'Tài liệu 1', kind: 'txt', status: 'mapped' } });
  await prisma.enrollment.update({ where: { studentId_courseId: { studentId, courseId } }, data: { chunkSeq: 1 } });
  await prisma.chunk.create({ data: { id: courseId + '_D1', materialId: 'm_' + courseId, code: 'D1', ord: 1, page: 1, title: 'Ngăn xếp', text: 'Ngăn xếp vào sau ra trước' } });
  for (const [i, n] of ['Ngăn xếp', 'Hàng đợi', 'Cây'].entries()) await prisma.concept.create({ data: { id: `${courseId}_${i}`, courseId, name: n, description: '', ord: i + 1, chunks: { create: [{ chunkId: courseId + '_D1' }] } } });
  await prisma.conceptPrereq.create({ data: { conceptId: courseId + '_1', prereqId: courseId + '_0' } });
};

test('đăng ký, đăng nhập sai nhiều lần bị chặn, đổi mật khẩu, khóa tài khoản', async () => {
  assert.equal((await call('/api/auth/register', { body: { email: 'x', password: 'matkhau-dai', fullName: 'A B' } })).status, 400);
  assert.equal((await call('/api/auth/register', { body: { email: 'a1@utt.vn', password: 'ngan', fullName: 'A B' } })).status, 400);
  const cookie = await fresh('a1@utt.vn');
  assert.equal((await call('/api/auth/register', { body: { email: 'A1@utt.vn', password: 'matkhau-dai', fullName: 'A B' } })).status, 409);
  const me = await call('/api/me', { cookie });
  assert.equal(me.body.fullName, 'Lê Văn Thử');
  assert.equal((await call('/api/courses', { cookie })).body.courses.length, 0);
  assert.equal((await call('/api/me/password', { cookie, body: { current: 'sai', next: 'matkhau-moi-1' } })).status, 400);
  assert.equal((await call('/api/me/password', { cookie, body: { current: 'matkhau-dai', next: 'matkhau-moi-1' } })).status, 200);
  assert.equal((await call('/api/me', { cookie })).status, 200, 'phiên đang dùng vẫn còn');
  let last = 0;
  for (let i = 0; i < 10; i++) last = (await call('/api/auth/login', { body: { email: 'a1@utt.vn', password: 'sai' + i } })).status;
  assert.equal(last, 429);
  assert.equal((await call('/api/auth/login', { body: { email: 'a1@utt.vn', password: 'matkhau-moi-1' } })).status, 429, 'đang bị chặn thì mật khẩu đúng cũng chờ');
  assert.equal((await call('/api/me/password', { cookie: await login('an@sv.utt.edu.vn'), body: { current: 'demo1234', next: 'matkhau-moi-1' } })).status, 403, 'tài khoản demo không đổi được');
  const admin = await login('admin@utt.edu.vn');
  const u = (await call('/api/admin/users', { cookie: admin })).body.users.find((x: any) => x.email === 'a1@utt.vn');
  assert.equal((await call('/api/admin/users/' + u.id, { cookie: admin, method: 'PATCH', body: { status: 'locked' } })).status, 200);
  assert.equal((await call('/api/me', { cookie })).status, 401, 'khóa là đăng xuất ngay');
  const r = await call(`/api/admin/users/${u.id}/reset-password`, { cookie: admin, method: 'POST' });
  assert.ok(r.body.tempPassword.length >= 8);
});

test('môn học: thêm, sửa, xóa; không với tới môn người khác', async () => {
  const a = await fresh('b1@utt.vn'), b = await fresh('b2@utt.vn');
  const { courseId } = await giveCourse(a);
  assert.equal((await call('/api/courses/' + courseId, { cookie: b, method: 'PATCH', body: { name: 'x' } })).status, 404);
  assert.equal((await call('/api/courses/' + courseId, { cookie: b, method: 'DELETE' })).status, 404);
  assert.equal((await call('/api/courses/' + courseId + '/map', { cookie: b })).status, 404);
  assert.equal((await call('/api/courses', { cookie: a, body: { name: '  ' } })).status, 400);
  assert.equal((await call('/api/courses', { cookie: a, body: { name: 'Y', examDate: '2020-01-01' } })).status, 400);
  assert.equal((await call('/api/courses/' + courseId, { cookie: a, method: 'PATCH', body: { name: 'Tên mới' } })).status, 200);
  assert.equal((await call('/api/courses', { cookie: a })).body.courses[0].name, 'Tên mới');
  assert.equal((await call('/api/me', { cookie: a, method: 'PATCH', body: { sessionMinutes: 45, freeSlots: { sat: ['08:00-10:00'] } } })).status, 200);
  assert.deepEqual((await call('/api/me', { cookie: a })).body.freeSlots, { sat: ['08:00-10:00'] });
  assert.equal((await call('/api/me', { cookie: a, method: 'PATCH', body: { freeSlots: {} } })).status, 400);
  assert.equal((await call('/api/courses/' + courseId, { cookie: a, method: 'DELETE' })).status, 200);
});

test('mã đoạn không trùng giữa hai tài liệu cùng môn', async () => {
  const cookie = await fresh('c1@utt.vn');
  const { courseId } = await giveCourse(cookie);
  const text = Array(60).fill('nội dung bài giảng').join(' ');
  const up = (title: string) => call('/api/materials', { cookie, body: { courseId, title, kind: 'pdf', pages: [{ page: 1, text }, { page: 2, text }] } });
  await up('A'); await up('B');
  const codes = (await prisma.chunk.findMany({ where: { material: { courseId } }, orderBy: { code: 'asc' } })).map((c) => c.code);
  assert.deepEqual(codes, ['D1', 'D2', 'D3', 'D4']);
  await new Promise((r) => setTimeout(r, 400)); // để việc nền (không có khóa AI) kết thúc
});

test('làm sai hết bài: làm lại được, buổi đã học được đánh dấu, làm lại không vượt ngưỡng 60', async () => {
  const cookie = await login('an@sv.utt.edu.vn');
  const les = (await call('/api/lessons/les_an_c3', { cookie })).body;
  const ans = (ok: boolean) => les.quiz.map((q: any) => ({ quizItemId: q.id, optionIndex: ok ? q.answer : (q.answer + 1) % 4 }));
  assert.equal((await call('/api/lessons/les_an_c3/answers', { cookie, body: { answers: ans(false).slice(0, 1) } })).status, 400, 'thiếu câu');
  const r1 = await call('/api/lessons/les_an_c3/answers', { cookie, body: { answers: ans(false) } });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const c = (await call('/api/courses', { cookie })).body.courses.find((x: any) => x.id === 'c-lang');
  assert.ok(c.plan.doneCount >= 1, 'đã học thì phải đếm');
  const doneAfterOne = c.plan.doneCount;
  let to = 0;
  for (let i = 0; i < 8; i++) { const r = await call('/api/lessons/les_an_c3/answers', { cookie, body: { answers: ans(true) } }); assert.equal(r.status, 200); to = r.body.mastery.to; }
  assert.ok(to > r1.body.mastery.to && to <= 60, `làm lại chỉ lên tới ngưỡng, được ${to}`);
  assert.equal((await call('/api/lessons/les_an_c3', { cookie })).body.answered.correct, 3);
  assert.equal((await call('/api/courses', { cookie })).body.courses.find((x: any) => x.id === 'c-lang').plan.doneCount, doneAfterOne, 'làm lại không đếm thêm buổi');
  const again = await call('/api/lessons', { cookie, body: { courseId: 'c-lang', conceptId: 'c3', fresh: true } });
  assert.equal(again.status, 202, 'đã làm kiểm tra thì xin được bài mới');
  await new Promise((r) => setTimeout(r, 400));
});

test('An xóa khái niệm không đụng dữ liệu của Bình', async () => {
  const n = () => prisma.mastery.count({ where: { studentId: 'st_binh' } });
  const before = await n();
  assert.equal((await call('/api/concepts/c8', { cookie: await login('an@sv.utt.edu.vn'), method: 'DELETE' })).status, 200);
  assert.equal(await n(), before);
  assert.equal((await call('/api/concepts/b_c1', { cookie: await login('an@sv.utt.edu.vn'), method: 'DELETE' })).status, 404);
});

test('kế hoạch trễ buổi thì tự xếp lại', async () => {
  const cookie = await login('binh@sv.utt.edu.vn');
  const p = await prisma.studyPlan.findFirstOrThrow({ where: { studentId: 'st_binh' }, orderBy: { version: 'desc' } });
  await prisma.planItem.updateMany({ where: { planId: p.id }, data: { date: new Date(Date.now() - 3 * 864e5) } });
  const r = (await call('/api/courses/c-lang-b/plan', { cookie })).body;
  assert.ok(r.version > p.version);
  assert.match(r.reason, /^Bạn trễ \d+ buổi/);
});

test('bản đồ: thêm, nối (chặn vòng), gộp', async () => {
  const cookie = await fresh('d1@utt.vn');
  const { courseId, studentId } = await giveCourse(cookie);
  await giveConcepts(courseId, studentId);
  const [a, b, c] = [0, 1, 2].map((i) => `${courseId}_${i}`);
  const add = await call(`/api/courses/${courseId}/concepts`, { cookie, body: { name: 'Ngăn xếp liên kết', prereqId: a } });
  assert.equal(add.status, 201);
  assert.equal(add.body.sourceCount, 1, 'tự gắn đoạn nguồn gần nhất');
  assert.equal((await call(`/api/courses/${courseId}/concepts`, { cookie, body: { name: 'cây' } })).status, 409);
  assert.equal((await call(`/api/concepts/${c}/prereqs`, { cookie, body: { prereqId: b } })).body.linked, true);
  assert.equal((await call(`/api/concepts/${a}/prereqs`, { cookie, body: { prereqId: c } })).status, 409, 'a→b→c, nối c→a là vòng');
  assert.equal((await call(`/api/concepts/${c}/prereqs`, { cookie, body: { prereqId: b } })).body.linked, false, 'bấm lần nữa là gỡ');
  await call(`/api/concepts/${c}/prereqs`, { cookie, body: { prereqId: b } });
  assert.equal((await call(`/api/concepts/${b}/merge`, { cookie, body: { intoId: a } })).status, 200);
  const map = (await call(`/api/courses/${courseId}/map`, { cookie })).body.concepts;
  assert.equal(map.length, 3);
  assert.deepEqual(map.find((x: any) => x.id === c).prereqs, [a], 'con của nút bị gộp nối sang nút đích');
});

test('luyện tập: lấy câu cũ khi AI nghỉ, không lộ đáp án, chấm được; tiến độ, tìm kiếm, thông báo', async () => {
  const cookie = await login('binh@sv.utt.edu.vn');
  const p = await call('/api/courses/c-lang-b/practice', { cookie, body: {} });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.items.length, 5);
  assert.equal(p.body.items[0].answer, undefined);
  assert.equal(p.body.items[0].retry, true, 'câu từng sai lên đầu');
  const r = await call('/api/courses/c-lang-b/practice/answers', { cookie, body: { answers: p.body.items.map((q: any) => ({ quizItemId: q.id, optionIndex: 0 })) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.perItem.length, 5);
  assert.equal(typeof r.body.perItem[0].answer, 'number');
  const g = (await call('/api/courses/c-lang-b/progress', { cookie })).body;
  assert.equal(g.days.length, 14);
  assert.ok(g.answered14 >= 14 && g.readiness > 0);
  assert.ok((await call('/api/search?q=' + encodeURIComponent('VÒNG'), { cookie })).body.results.some((x: any) => x.title === 'Vòng lặp'));
  assert.equal((await call('/api/notifications', { cookie })).status, 200);
  assert.equal((await call('/api/courses/c-lang/progress', { cookie })).status, 404, 'môn của An');
});

test('quản trị: cấu hình, bài bị báo sai, đặt lại dữ liệu mẫu', async () => {
  const st = await login('binh@sv.utt.edu.vn'), admin = await login('admin@utt.edu.vn');
  assert.equal((await call('/api/admin/users', { cookie: st })).status, 403);
  assert.equal((await call('/api/admin/config', { cookie: admin, method: 'PATCH', body: { model: 'x y' } })).status, 400);
  assert.equal((await call('/api/admin/config', { cookie: admin, method: 'PATCH', body: { dailyBudgetUsd: 2 } })).body.settings.dailyBudgetUsd, 2);
  await call('/api/lessons/les_binh_c4/rating', { cookie: st, body: { rating: 'wrong' } });
  const list = (await call('/api/admin/flagged', { cookie: admin })).body.lessons;
  assert.equal(list[0].id, 'les_binh_c4');
  assert.ok(list[0].sources.length >= 1);
  assert.equal((await call('/api/admin/flagged/les_binh_c4', { cookie: admin, body: { action: 'retract' } })).status, 200);
  assert.equal((await call('/api/lessons/les_binh_c4', { cookie: st })).status, 409, 'bài đã thu hồi');
  assert.equal((await call('/api/admin/reset-demo', { cookie: admin, method: 'POST' })).status, 200);
  const an = await login('an@sv.utt.edu.vn');
  assert.equal((await call('/api/courses/c-lang/diagnostic', { cookie: an })).body.status, 'open');
  assert.equal((await call('/api/lessons/les_binh_c4', { cookie: await login('binh@sv.utt.edu.vn') })).status, 200);
});

test('việc nền quá hạn bị đánh dấu lỗi thay vì chờ mãi', async () => {
  await prisma.job.create({ data: { id: 'job_old', task: 'x', status: 'running', startedAt: new Date(Date.now() - 10 * 60_000) } });
  const r = await call('/api/jobs/job_old', { cookie: await login('admin@utt.edu.vn') });
  assert.equal(r.body.status, 'error');
  assert.equal(r.body.error.code, 'INTERRUPTED');
});
