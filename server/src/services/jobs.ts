// Việc nền (AI chạy 1–4 phút): trạng thái ghi vào bảng Job, UI poll GET /api/jobs/:id mỗi 2 giây.
// Trên Vercel, waitUntil giữ hàm sống tới maxDuration (300 s) sau khi đã trả lời; chạy cục bộ thì tiến trình tự giữ.
// ponytail: không hàng đợi; nâng lên Vercel Queues/Workflow khi một việc cần quá 5 phút.
import { waitUntil } from '@vercel/functions';
import { prisma } from '../db.ts';
import { HttpError, shortId } from '../http.ts';

export type StepFn = (step: string, progress: number) => Promise<void>;

export async function startJob(task: string, studentId: string | null, payload: Record<string, any>, run: (step: StepFn) => Promise<Record<string, any>>) {
  const job = await prisma.job.create({ data: { id: shortId('job'), task, studentId, payload, status: 'queued' } });
  const step: StepFn = async (s, progress) => { await prisma.job.update({ where: { id: job.id }, data: { status: 'running', step: s, progress } }); };
  const work = async () => {
    await new Promise((r) => setImmediate(r)); // để lời gọi ghi xong jobId trước khi việc chạy
    try {
      const result = await run(step);
      await prisma.job.update({ where: { id: job.id }, data: { status: 'done', progress: 100, result, endedAt: new Date() } });
    } catch (e) {
      const err = e instanceof HttpError ? { code: e.code, message: e.message, ...(e.extra ?? {}) } : { code: 'INTERNAL_ERROR', message: 'Việc nền gặp lỗi không mong đợi' };
      if (!(e instanceof HttpError)) console.error(`[job ${job.id}]`, e);
      await prisma.job.update({ where: { id: job.id }, data: { status: 'error', error: err, retryable: err.code !== 'AI_BUDGET_EXCEEDED', endedAt: new Date() } }).catch(() => {});
    }
  };
  waitUntil(work());
  return job;
}

const STALE_MSG = 'Xử lý bị gián đoạn, bấm Thử lại';
/** Việc chạy quá hạn (máy chủ bị ngắt giữa chừng) → đánh dấu lỗi để UI cho "Thử lại" thay vì chờ mãi. Gọi khi đọc, không cần cron. */
export async function reapStaleJobs(olderThanMin = 6) {
  const before = new Date(Date.now() - olderThanMin * 60_000);
  const { count } = await prisma.job.updateMany({ where: { status: { in: ['queued', 'running'] }, startedAt: { lt: before } }, data: { status: 'error', error: { code: 'INTERRUPTED', message: STALE_MSG }, endedAt: new Date() } });
  if (!count) return 0;
  await prisma.material.updateMany({ where: { status: { in: ['uploaded', 'extracted', 'indexed'] }, createdAt: { lt: before } }, data: { status: 'failed', error: STALE_MSG } });
  await prisma.diagnostic.updateMany({ where: { status: 'pending', createdAt: { lt: before } }, data: { status: 'failed' } });
  await prisma.lesson.updateMany({ where: { status: 'pending', createdAt: { lt: before } }, data: { status: 'failed', error: STALE_MSG } });
  return count;
}

export async function getJob(id: string, studentId: string | null) {
  await reapStaleJobs();
  const job = await prisma.job.findUnique({ where: { id } });
  if (!job || (job.studentId && job.studentId !== studentId)) return null;
  const base = { id: job.id, task: job.task, status: job.status, progress: job.progress, startedAt: job.startedAt.toISOString() };
  if (job.status === 'done') return { ...base, ...(job.result as Record<string, unknown>) };
  if (job.status === 'error') return { ...base, error: job.error, retryable: job.retryable };
  return { ...base, step: job.step ?? 'Đang chuẩn bị' };
}
