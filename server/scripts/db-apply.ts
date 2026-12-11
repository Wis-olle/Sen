// Tạo bảng trên Turso từ prisma/schema.prisma (prisma db push không nói chuyện được với Turso).
// Chạy lại an toàn: bảng đã có thì chỉ thêm cột còn thiếu. ponytail: không đổi kiểu/xóa cột; việc đó làm tay bằng turso db shell.
import { execSync } from 'node:child_process';
import { createClient } from '@libsql/client/web';
import { tursoToken, tursoUrl } from '../src/db.ts';

if (!tursoUrl) throw new Error('Thiếu TURSO_DATABASE_URL');
const db = createClient({ url: tursoUrl, authToken: tursoToken });
const sql = execSync('npx prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script', { encoding: 'utf8' });

let added = 0;
for (const stmt of sql.split(/;\s*\n/).map((s) => s.replace(/^--.*$/gm, '').trim()).filter(Boolean)) {
  const table = stmt.match(/^CREATE TABLE "(\w+)"/)?.[1];
  const exists = table ? (await db.execute(`PRAGMA table_info("${table}")`)).rows : [];
  if (table && exists.length) {
    const have = new Set(exists.map((r) => r.name));
    for (const line of stmt.split('\n').slice(1)) {
      const col = line.trim().match(/^"(\w+)" /)?.[1];
      if (col && !have.has(col)) { await db.execute(`ALTER TABLE "${table}" ADD COLUMN ${line.trim().replace(/,$/, '')}`); added++; }
    }
  } else await db.execute(stmt.replace(/^CREATE (UNIQUE )?INDEX /, (_, u) => `CREATE ${u ?? ''}INDEX IF NOT EXISTS `));
}
console.log(`Turso: bảng đã sẵn sàng${added ? `, thêm ${added} cột` : ''}`);
