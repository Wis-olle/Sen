// Đếm theo cửa sổ cố định trong CSDL. ponytail: hai yêu cầu trùng thời điểm có thể đếm thiếu 1 — đủ để chặn dò mật khẩu.
import { prisma } from '../db.ts';
import { fail } from '../http.ts';

/** Ném 429 khi đã chạm max trong cửa sổ; chưa tăng bộ đếm (dùng trước khi biết kết quả, vd trước khi kiểm mật khẩu). */
export async function assertUnder(key: string, max: number) {
  const row = await prisma.rateLimit.findUnique({ where: { key } });
  if (row && row.resetAt > new Date() && row.count >= max) {
    const min = Math.max(1, Math.ceil((row.resetAt.getTime() - Date.now()) / 60_000));
    throw fail(429, 'RATE_LIMITED', `Bạn thử quá nhiều lần. Chờ khoảng ${min} phút rồi thử lại.`);
  }
}

export async function bump(key: string, windowSec: number) {
  const now = new Date(), resetAt = new Date(now.getTime() + windowSec * 1000);
  const row = await prisma.rateLimit.findUnique({ where: { key } });
  if (row && row.resetAt > now) await prisma.rateLimit.update({ where: { key }, data: { count: { increment: 1 } } });
  else await prisma.rateLimit.upsert({ where: { key }, update: { count: 1, resetAt }, create: { key, count: 1, resetAt } });
}

export const clearLimit = (key: string) => prisma.rateLimit.deleteMany({ where: { key } });
