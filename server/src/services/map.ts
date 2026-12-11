// Bản đồ kiến thức của một môn theo góc nhìn một sinh viên: khái niệm + tiên quyết + mức thành thạo + đoạn nguồn của chính họ.
// Sửa tên / xóa khái niệm ghi source = human — "người sửa luôn thắng", AI dựng lại bản đồ không ghi đè (conceptmap.ts).
import { prisma } from '../db.ts';
import { effectiveScore, masteryView } from '../domain/mastery.ts';
import { daysBetween } from '../domain/planner.ts';
import { fail, fmtDM, shortId } from '../http.ts';
import { rankChunks } from './tutor.ts';

export async function courseMap(studentId: string, courseId: string, now = new Date()) {
  const enr = await prisma.enrollment.findUnique({ where: { studentId_courseId: { studentId, courseId } }, include: { course: true } });
  if (!enr) throw fail(404, 'NOT_FOUND', 'Không tìm thấy môn học của bạn');
  const [concepts, masteries, memories, diag] = await Promise.all([
    prisma.concept.findMany({
      where: { courseId }, orderBy: { ord: 'asc' },
      include: { prereqs: true, chunks: { where: { chunk: { material: { studentId } } }, include: { chunk: { select: { code: true, page: true } } } } },
    }),
    prisma.mastery.findMany({ where: { studentId, concept: { courseId } } }),
    prisma.memory.findMany({ where: { studentId, active: true, kind: 'misconception', concept: { courseId } } }),
    prisma.diagnostic.findFirst({ where: { studentId, courseId, status: 'submitted' } }),
  ]);
  const byId = new Map(masteries.map((m) => [m.conceptId, m]));
  return {
    courseId, courseName: enr.course.name, diagnosticDone: Boolean(diag),
    concepts: concepts.map((c) => {
      const m = byId.get(c.id);
      const score = m ? Math.round(effectiveScore(m, now)) : 0;
      const ago = m?.lastReviewedAt ? daysBetween(m.lastReviewedAt, now) : null;
      const mis = memories.find((x) => x.conceptId === c.id);
      return {
        id: c.id, name: c.name, description: c.description, chapter: c.chapter, source: c.source, ord: c.ord,
        ...masteryView(score), assessed: Boolean(m), correct: m?.correct ?? 0, wrong: m?.wrong ?? 0,
        lastReviewed: ago === null ? null : { value: ago, unit: 'ngày' },
        prereqs: c.prereqs.map((p) => p.prereqId),
        sources: c.chunks.map((k) => ({ code: k.chunk.code, page: k.chunk.page })).sort((a, b) => a.page - b.page),
        note: mis ? `Hay nhầm: ${mis.text}` : m?.lastReviewedAt ? `Ôn lần cuối ${fmtDM(m.lastReviewedAt)}` : 'Chưa học',
      };
    }),
  };
}

async function ownConcept(studentId: string, id: string) {
  const c = await prisma.concept.findUnique({ where: { id }, include: { course: { include: { enrollments: { where: { studentId } } } } } });
  if (!c || !c.course.enrollments.length) throw fail(404, 'NOT_FOUND', 'Không tìm thấy khái niệm trong môn của bạn');
  return c;
}

export async function renameConcept(studentId: string, id: string, body: { name?: unknown; description?: unknown }) {
  await ownConcept(studentId, id);
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : undefined;
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 400) : undefined;
  if (!name && description === undefined) throw fail(400, 'VALIDATION_ERROR', 'Cần tên hoặc mô tả mới');
  const c = await prisma.concept.update({ where: { id }, data: { ...(name ? { name } : {}), ...(description !== undefined ? { description } : {}), source: 'human' } });
  return { id: c.id, name: c.name, description: c.description, source: c.source };
}

export async function deleteConcept(studentId: string, id: string) {
  await ownConcept(studentId, id);
  // Nối tắt: con của khái niệm bị xóa nhận tiên quyết của nó, để chuỗi học không đứt
  const [ins, outs] = await Promise.all([prisma.conceptPrereq.findMany({ where: { conceptId: id } }), prisma.conceptPrereq.findMany({ where: { prereqId: id } })]);
  await prisma.$transaction(async (tx) => {
    for (const o of outs) for (const i of ins) await tx.conceptPrereq.upsert({ where: { conceptId_prereqId: { conceptId: o.conceptId, prereqId: i.prereqId } }, update: {}, create: { conceptId: o.conceptId, prereqId: i.prereqId } });
    await tx.concept.delete({ where: { id } });
  });
  return { ok: true };
}

/** Thêm khái niệm tay: tự gắn 3 đoạn nguồn gần nhất để còn soạn bài được; nối sau khái niệm đang chọn nếu có. */
export async function addConcept(studentId: string, courseId: string, body: { name?: unknown; description?: unknown; prereqId?: unknown }) {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  if (!name) throw fail(400, 'VALIDATION_ERROR', 'Nhập tên khái niệm');
  const enr = await prisma.enrollment.findUnique({ where: { studentId_courseId: { studentId, courseId } } });
  if (!enr) throw fail(404, 'NOT_FOUND', 'Không tìm thấy môn học của bạn');
  const [concepts, chunks] = await Promise.all([
    prisma.concept.findMany({ where: { courseId } }),
    prisma.chunk.findMany({ where: { material: { studentId, courseId } } }),
  ]);
  if (concepts.some((c) => c.name.toLocaleLowerCase('vi') === name.toLocaleLowerCase('vi'))) throw fail(409, 'CONFLICT', 'Đã có khái niệm tên này');
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 400) : '';
  const prereqId = concepts.find((c) => c.id === body.prereqId)?.id;
  const found = rankChunks(`${name} ${description}`, chunks, 3);
  const id = shortId('k');
  await prisma.concept.create({
    data: {
      id, courseId, name, description, ord: concepts.reduce((n, c) => Math.max(n, c.ord), 0) + 1, source: 'human',
      chunks: { create: found.map((c) => ({ chunkId: c.id })) },
      ...(prereqId ? { prereqs: { create: [{ prereqId }] } } : {}),
    },
  });
  return { id, name, sourceCount: found.length };
}

/** Bật/tắt cạnh "cần prereqId trước". Không cho tạo vòng. */
export async function togglePrereq(studentId: string, id: string, prereqId: unknown) {
  const c = await ownConcept(studentId, id);
  if (typeof prereqId !== 'string' || prereqId === id) throw fail(400, 'VALIDATION_ERROR', 'Chọn một khái niệm khác để nối');
  const edges = await prisma.conceptPrereq.findMany({ where: { concept: { courseId: c.courseId } } });
  if (edges.some((e) => e.conceptId === id && e.prereqId === prereqId)) {
    await prisma.conceptPrereq.delete({ where: { conceptId_prereqId: { conceptId: id, prereqId } } });
    return { linked: false };
  }
  const p = await ownConcept(studentId, prereqId);
  if (p.courseId !== c.courseId) throw fail(400, 'VALIDATION_ERROR', 'Hai khái niệm phải cùng môn');
  const needs = (x: string, seen = new Set<string>()): boolean => x === id || (!seen.has(x) && Boolean(seen.add(x)) && edges.filter((e) => e.conceptId === x).some((e) => needs(e.prereqId, seen)));
  if (needs(prereqId)) throw fail(409, 'CONFLICT', `Không nối được: “${p.name}” đã cần “${c.name}” trước, nối nữa sẽ thành vòng`);
  await prisma.conceptPrereq.create({ data: { conceptId: id, prereqId } });
  return { linked: true };
}

/** Gộp id vào intoId: đoạn nguồn, câu hỏi, bài học, trí nhớ chuyển sang; điểm giữ của khái niệm đích. */
export async function mergeConcept(studentId: string, id: string, intoId: unknown) {
  const from = await ownConcept(studentId, id);
  if (typeof intoId !== 'string' || intoId === id) throw fail(400, 'VALIDATION_ERROR', 'Chọn một khái niệm khác để gộp vào');
  const into = await ownConcept(studentId, intoId);
  if (into.courseId !== from.courseId) throw fail(400, 'VALIDATION_ERROR', 'Hai khái niệm phải cùng môn');
  const [chunkA, chunkB, edges, masteryB, masteryA] = await Promise.all([
    prisma.conceptChunk.findMany({ where: { conceptId: id } }),
    prisma.conceptChunk.findMany({ where: { conceptId: intoId } }),
    prisma.conceptPrereq.findMany({ where: { concept: { courseId: from.courseId } } }),
    prisma.mastery.findUnique({ where: { studentId_conceptId: { studentId, conceptId: intoId } } }),
    prisma.mastery.findUnique({ where: { studentId_conceptId: { studentId, conceptId: id } } }),
  ]);
  const has = new Set(chunkB.map((x) => x.chunkId));
  // dồn cạnh của id sang intoId, bỏ cạnh trùng, tự trỏ, và cạnh làm thành vòng
  const kept = edges.filter((e) => e.conceptId !== id && e.prereqId !== id);
  const reach = (x: string, target: string, seen = new Set<string>()): boolean => x === target || (!seen.has(x) && Boolean(seen.add(x)) && kept.filter((e) => e.conceptId === x).some((e) => reach(e.prereqId, target, seen)));
  const added: Array<{ conceptId: string; prereqId: string }> = [];
  for (const e of edges.filter((x) => x.conceptId === id || x.prereqId === id)) {
    const n = { conceptId: e.conceptId === id ? intoId : e.conceptId, prereqId: e.prereqId === id ? intoId : e.prereqId };
    if (n.conceptId === n.prereqId || kept.some((k) => k.conceptId === n.conceptId && k.prereqId === n.prereqId) || reach(n.prereqId, n.conceptId)) continue;
    kept.push(n);
    added.push(n);
  }
  const move = { where: { conceptId: id }, data: { conceptId: intoId } };
  await prisma.$transaction([
    prisma.conceptChunk.createMany({ data: chunkA.filter((x) => !has.has(x.chunkId)).map((x) => ({ conceptId: intoId, chunkId: x.chunkId })) }),
    prisma.quizItem.updateMany(move), prisma.lesson.updateMany(move), prisma.memory.updateMany(move), prisma.planItem.updateMany(move),
    ...(masteryA && !masteryB ? [prisma.mastery.update({ where: { studentId_conceptId: { studentId, conceptId: id } }, data: { conceptId: intoId } })] : []),
    prisma.conceptPrereq.createMany({ data: added }),
    prisma.concept.update({ where: { id: intoId }, data: { source: 'human' } }),
    prisma.concept.delete({ where: { id } }),
  ]);
  return { id: intoId, name: into.name };
}
