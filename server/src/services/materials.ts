// Kho học liệu: trình duyệt trích chữ từ PDF rồi gửi lên theo trang → cắt đoạn (mã D1, D2… liên tục trong môn) → AI dựng bản đồ khái niệm.
// Vì sao trích ở trình duyệt: Vercel giới hạn thân yêu cầu 4,5 MB (giáo trình 7 MB), và máy chủ không phải mở PDF lạ.
import { prisma } from '../db.ts';
import { CONFIG } from '../domain/config.ts';
import { fail, isoDate, shortId } from '../http.ts';
import { mapConcepts } from '../ai/conceptmap.ts';
import { reapStaleJobs, startJob, type StepFn } from './jobs.ts';

const KINDS = ['pdf', 'txt', 'md', 'docx', 'pptx'];
const PAGED = ['pdf', 'pptx']; // giữ số trang/slide gốc để trích dẫn

// Font tiếng Việt trong nhiều PDF của trường ánh xạ ư/Ư sang ƣ/Ƣ (U+01A3/U+01A2)
export const fixVietnamese = (s: string) => s.replace(/\u01a3/g, 'ư').replace(/\u01a2/g, 'Ư');

export type PageText = { page: number; text: string };

/** Văn bản thường: cắt theo đoạn trống thành khối ~chunkChars ký tự, "trang" = số thứ tự khối. */
export function splitText(text: string): PageText[] {
  const out: PageText[] = [];
  let cur = '';
  for (const para of text.replace(/\r/g, '').split(/\n\s*\n/)) {
    if (cur && cur.length + para.length > CONFIG.ingest.chunkChars) { out.push({ page: out.length + 1, text: cur }); cur = ''; }
    cur += (cur ? '\n\n' : '') + para;
  }
  if (cur.trim()) out.push({ page: out.length + 1, text: cur });
  return out;
}

/** Bỏ dòng số trang đầu/cuối, gộp xuống dòng giữa câu; tiêu đề = dòng có nghĩa đầu tiên. */
export function toChunks(pages: PageText[]) {
  return pages
    .map((p) => {
      const lines = p.text.split('\n').map((l) => l.trim()).filter(Boolean);
      if (/^\d{1,4}$/.test(lines[0] ?? '')) lines.shift();
      if (/^\d{1,4}$/.test(lines.at(-1) ?? '')) lines.pop();
      const text = lines.join('\n').replace(/([^.:;!?\n])\n(?=\p{Ll})/gu, '$1 ');
      const title = (lines.find((l) => l.length > 6 && !/^\d+$/.test(l)) ?? '').slice(0, 90);
      return { page: p.page, title, text };
    })
    .filter((c) => c.text.length >= CONFIG.ingest.minChunkChars);
}

export async function listMaterials(studentId: string) {
  await reapStaleJobs();
  const mats = await prisma.material.findMany({
    where: { studentId }, orderBy: { createdAt: 'desc' },
    include: { course: true, chunks: { select: { page: true, concepts: { select: { conceptId: true } } } } },
  });
  const jobs = await prisma.job.findMany({ where: { studentId, task: 'material.ingest', status: { in: ['queued', 'running'] } } });
  return mats.map((m) => {
    const job = jobs.find((j) => (j.payload as any)?.materialId === m.id);
    return {
      id: m.id, title: m.title, kind: m.kind, courseId: m.courseId, courseName: m.course.name, createdAt: m.createdAt.toISOString(), date: isoDate(m.createdAt),
      status: m.status, error: m.error, pageCount: new Set(m.chunks.map((c) => c.page)).size, chunkCount: m.chunks.length,
      conceptCount: new Set(m.chunks.flatMap((c) => c.concepts.map((k) => k.conceptId))).size,
      job: job ? { id: job.id, step: job.step, progress: job.progress } : null,
    };
  });
}

export type UploadInput = { courseId?: unknown; title?: unknown; kind?: unknown; pages?: unknown };

export async function uploadMaterial(student: { id: string }, input: UploadInput) {
  const { ingest: K } = CONFIG;
  if (typeof input.courseId !== 'string') throw fail(400, 'VALIDATION_ERROR', 'Chọn môn học cho tài liệu');
  const kind = String(input.kind ?? '').toLowerCase();
  if (!KINDS.includes(kind)) throw fail(400, 'VALIDATION_ERROR', 'Chỉ nhận PDF, Word (.docx), PowerPoint (.pptx), TXT hoặc MD');
  if (!Array.isArray(input.pages) || !input.pages.length) throw fail(400, 'VALIDATION_ERROR', 'Tài liệu không có nội dung');
  if (input.pages.length > K.maxPages) throw fail(400, 'VALIDATION_ERROR', `Mỗi lần tải tối đa ${K.maxPages} trang, hãy chọn khoảng trang`);
  const raw = input.pages.map((p: any) => ({ page: Math.max(1, Math.floor(Number(p?.page)) || 1), text: fixVietnamese(String(p?.text ?? '')) }));
  if (raw.reduce((n, p) => n + p.text.length, 0) > K.maxTotalChars) throw fail(400, 'VALIDATION_ERROR', 'Tài liệu quá dài, hãy chia nhỏ');
  const enr = await prisma.enrollment.findUnique({ where: { studentId_courseId: { studentId: student.id, courseId: input.courseId } } });
  if (!enr) throw fail(404, 'NOT_FOUND', 'Bạn không học môn này');

  const pages = PAGED.includes(kind) ? raw.map((p) => ({ ...p, text: p.text.slice(0, K.maxPageChars) })) : splitText(raw.map((p) => p.text).join('\n\n')).slice(0, K.maxPages);
  const chunks = toChunks(pages);
  if (!chunks.length) throw fail(422, 'EXTRACT_FAILED', 'Không trích được chữ từ tài liệu (có thể là bản scan hoặc quá ngắn). Hãy tải bản có chữ.');

  const id = shortId('m');
  const courseId = input.courseId;
  const title = (String(input.title ?? '').trim() || 'Tài liệu không tên').slice(0, 160);
  await prisma.$transaction(async (tx) => {
    const { chunkSeq } = await tx.enrollment.update({ where: { studentId_courseId: { studentId: student.id, courseId } }, data: { chunkSeq: { increment: chunks.length } } });
    const start = chunkSeq - chunks.length;
    await tx.material.create({ data: { id, studentId: student.id, courseId, title, kind, status: 'indexed' } });
    await tx.chunk.createMany({ data: chunks.map((c, i) => ({ id: `${id}_D${start + i + 1}`, materialId: id, code: `D${start + i + 1}`, ord: i + 1, page: c.page, title: c.title, text: c.text })) });
  });
  return ingestJob(student.id, id, chunks.length);
}

async function ingestJob(studentId: string, materialId: string, chunkCount: number) {
  const job = await startJob('material.ingest', studentId, { materialId }, (step) => ingest(materialId, chunkCount, step));
  return { materialId, jobId: job.id, pollMs: 2000 };
}

async function ingest(materialId: string, chunkCount: number, step: StepFn) {
  try {
    await step('Đang dựng bản đồ khái niệm', 55);
    const conceptCount = await mapConcepts(materialId);
    await prisma.material.update({ where: { id: materialId }, data: { status: 'mapped', error: null } });
    return { materialId, chunkCount, conceptCount };
  } catch (e) {
    await prisma.material.updateMany({ where: { id: materialId }, data: { status: 'failed', error: (e as Error).message } }); // updateMany: sinh viên có thể đã xóa giữa chừng
    throw e;
  }
}

/** Thử lại: các đoạn đã có sẵn trong CSDL, chỉ chạy lại bước AI dựng bản đồ. */
export async function retryMaterial(studentId: string, id: string) {
  const m = await prisma.material.findUnique({ where: { id }, include: { _count: { select: { chunks: true } } } });
  if (!m || m.studentId !== studentId) throw fail(404, 'NOT_FOUND', 'Không tìm thấy tài liệu');
  if (m.status !== 'failed') throw fail(409, 'CONFLICT', 'Tài liệu không ở trạng thái lỗi');
  if (!m._count.chunks) throw fail(409, 'CONFLICT', 'Tài liệu này chưa trích được chữ, hãy xóa và tải lại');
  await prisma.material.update({ where: { id }, data: { status: 'indexed', error: null } });
  return ingestJob(studentId, id, m._count.chunks);
}

export async function deleteMaterial(studentId: string, id: string) {
  const { count } = await prisma.material.deleteMany({ where: { id, studentId } });
  if (!count) throw fail(404, 'NOT_FOUND', 'Không tìm thấy tài liệu');
  return { ok: true };
}
