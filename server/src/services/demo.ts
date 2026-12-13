// Đưa hai sinh viên mẫu về trạng thái ban đầu (An chưa chẩn đoán) trước buổi trình bày — nút trong màn Người dùng của quản trị.
import { prisma } from '../db.ts';
import { DEMO_EMAILS, demoEnabled } from '../auth.ts';
import { fail } from '../http.ts';
import { seedDemo } from '../../prisma/seed.ts';

export async function resetDemo() {
  if (!demoEnabled()) throw fail(409, 'CONFLICT', 'Hệ thống đang tắt tài khoản mẫu');
  const of = { some: { student: { user: { email: { in: DEMO_EMAILS } } } } };
  await prisma.course.deleteMany({ where: { enrollments: of } });
  await prisma.user.deleteMany({ where: { email: { in: DEMO_EMAILS } } });
  await seedDemo();
  return { ok: true, message: 'Đã đưa tài khoản An và Bình về trạng thái ban đầu' };
}
