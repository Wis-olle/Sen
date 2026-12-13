// Đặt lại mật khẩu quản trị trực tiếp trong CSDL (Turso nếu có TURSO_DATABASE_URL, không thì dev.db).
// Chạy: node --env-file=<tệp env> scripts/set-admin-password.ts — mật khẩu gõ vào không hiện ra màn hình.
import { createInterface } from 'node:readline';
import { prisma } from '../src/db.ts';
import { hashPassword } from '../src/auth.ts';

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();
let mute = false;
const show = process.argv.includes('--show'); // hiện mật khẩu khi gõ, để tự kiểm tra
(rl as any)._writeToOutput = (s: string) => { if (!mute) process.stdout.write(s); };
async function ask(q: string, hidden = false) {
  process.stdout.write(q);
  mute = hidden && !show;
  const { value } = await lines.next();
  mute = false;
  if (hidden) process.stdout.write('\n');
  return String(value ?? '');
}

const admins = await prisma.user.findMany({ where: { role: 'admin' } });
if (!admins.length) { console.log('Chưa có tài khoản quản trị nào.'); process.exit(1); }
console.log('Tài khoản quản trị:', admins.map((a) => a.email).join(', '));
const email = admins.length === 1 ? admins[0].email : (await ask('Email quản trị cần đặt lại: ')).trim().toLowerCase();
const pw = await ask('Mật khẩu mới (từ 8 ký tự): ', true);
const again = await ask('Nhập lại mật khẩu: ', true);
rl.close();
if (pw.length < 8) { console.log('Mật khẩu quá ngắn, chưa đổi gì.'); process.exit(1); }
if (pw !== again) { console.log('Hai lần nhập không khớp, chưa đổi gì.'); process.exit(1); }
await prisma.user.update({ where: { email }, data: { passwordHash: hashPassword(pw), status: 'active' } });
await prisma.rateLimit.deleteMany({ where: { key: { contains: email } } }); // gỡ khóa do nhập sai trước đó
console.log(`Đã đặt lại mật khẩu cho ${email}. Giờ đăng nhập ở trang web được rồi.`);
await prisma.$disconnect();
