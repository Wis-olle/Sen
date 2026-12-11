// Chấm câu trắc nghiệm ngoài bài chẩn đoán (bài học, luyện tập): ghi Attempt, cập nhật Mastery từng khái niệm, ghi/tắt Memory.
import { prisma } from '../db.ts';
import { CONFIG } from '../domain/config.ts';
import { applyAttempt, effectiveScore, masteryView } from '../domain/mastery.ts';
import { fail, fmtDM, shortId } from '../http.ts';

export type Answer = { quizItemId: string; optionIndex: number | null; seconds?: number };
type Item = { id: string; ord: number; conceptId: string; answer: string; difficulty: number; misconception: string | null; concept: { name: string } };

/** Làm lại câu đã biết đáp án chỉ tính nửa công và không vượt ngưỡng "đạt"; muốn cao hơn phải học bài mới hoặc luyện câu mới. */
function retakeScore(from: number, to: number): number {
  if (to <= from) return to;
  return Math.max(from, Math.min(CONFIG.weakThreshold, Math.round((from + (to - from) / 2) * 10) / 10));
}

export async function gradeItems(studentId: string, items: Item[], answers: unknown, where: string, now = new Date()) {
  if (!Array.isArray(answers) || !answers.length) throw fail(400, 'VALIDATION_ERROR', 'Thiếu mảng answers');
  const byId = new Map(items.map((q) => [q.id, q]));
  const given = new Map<string, Answer>();
  for (const a of answers as Answer[]) {
    if (!byId.has(a?.quizItemId)) throw fail(400, 'VALIDATION_ERROR', `Câu ${a?.quizItemId ?? '?'} không thuộc phần này`);
    given.set(a.quizItemId, a);
  }
  const missing = items.length - given.size;
  if (missing) throw fail(400, 'VALIDATION_ERROR', `Thiếu câu trả lời cho ${missing} câu`);

  const graded = items.map((q) => { const a = given.get(q.id)!; return { q, a, correct: a.optionIndex !== null && a.optionIndex !== undefined && String(a.optionIndex) === q.answer }; });
  const conceptIds = [...new Set(items.map((q) => q.conceptId))];
  const [masteries, before, memories] = await Promise.all([
    prisma.mastery.findMany({ where: { studentId, conceptId: { in: conceptIds } } }),
    prisma.attempt.findMany({ where: { studentId, quizItemId: { in: items.map((q) => q.id) } }, select: { quizItemId: true } }),
    prisma.memory.findMany({ where: { studentId, kind: 'misconception', active: true } }),
  ]);
  const seen = new Set(before.map((x) => x.quizItemId));

  const concepts = conceptIds.map((id) => {
    const m = masteries.find((x) => x.conceptId === id);
    const mine = graded.filter((g) => g.q.conceptId === id);
    const from = m ? effectiveScore(m, now) : 0;
    let state = { score: m?.score ?? 0, stability: m?.stability ?? CONFIG.init.stability, lastReviewedAt: m?.lastReviewedAt ?? null, streakWrong: m?.streakWrong ?? 0, streakCorrect: m?.streakCorrect ?? 0 };
    for (const g of mine) state = applyAttempt(state, g.correct, g.q.difficulty, now);
    if (mine.every((g) => seen.has(g.q.id))) state = { ...state, score: retakeScore(from, state.score) };
    return { id, name: mine[0].q.concept.name, from, state, right: mine.filter((g) => g.correct).length, wrong: mine.filter((g) => !g.correct).length };
  });

  const changed: Array<{ id: string; kind: string; conceptId: string | null; action: string; text: string }> = [];
  const newMem: Array<{ id: string; studentId: string; conceptId: string; kind: string; text: string; evidence: string; createdAt: Date }> = [];
  const offIds: string[] = [];
  for (const g of graded) {
    if (g.correct || !g.q.misconception) continue;
    const old = memories.find((m) => m.text === g.q.misconception);
    if (old) changed.push({ id: old.id, kind: old.kind, conceptId: old.conceptId, action: 'kept', text: old.text });
    else if (!newMem.some((m) => m.text === g.q.misconception)) {
      const m = { id: shortId('mem'), studentId, conceptId: g.q.conceptId, kind: 'misconception', text: g.q.misconception, evidence: `sai câu ${g.q.ord} ${where} ${g.q.concept.name} (${fmtDM(now)})`, createdAt: now };
      newMem.push(m);
      changed.push({ id: m.id, kind: m.kind, conceptId: m.conceptId, action: 'created', text: m.text });
    }
  }
  for (const c of concepts) if (c.state.streakCorrect >= CONFIG.update.deactivateAfterCorrect) {
    for (const m of memories.filter((x) => x.conceptId === c.id)) { offIds.push(m.id); changed.push({ id: m.id, kind: m.kind, conceptId: m.conceptId, action: 'deactivated', text: m.text }); }
  }

  await prisma.$transaction([
    prisma.attempt.createMany({ data: graded.map((g) => ({ id: shortId('at'), quizItemId: g.q.id, studentId, answer: String(g.a.optionIndex ?? ''), correct: g.correct, seconds: g.a.seconds ?? null, at: now })) }),
    ...concepts.map((c) => prisma.mastery.upsert({
      where: { studentId_conceptId: { studentId, conceptId: c.id } },
      update: { ...c.state, correct: { increment: c.right }, wrong: { increment: c.wrong } },
      create: { studentId, conceptId: c.id, ...c.state, correct: c.right, wrong: c.wrong },
    })),
    prisma.memory.createMany({ data: newMem }),
    prisma.memory.updateMany({ where: { id: { in: offIds } }, data: { active: false } }),
  ]);

  return {
    correct: graded.filter((g) => g.correct).length, total: graded.length,
    perItem: graded.map((g) => ({ quizItemId: g.q.id, correct: g.correct, answer: Number(g.q.answer) })),
    concepts: concepts.map((c) => ({ conceptId: c.id, conceptName: c.name, from: Math.round(c.from), to: c.state.score, ...masteryView(c.state.score) })),
    memoriesChanged: changed,
  };
}
