// Cục bộ: SQLite (better-sqlite3). Trên mạng: Turso qua HTTP khi có TURSO_DATABASE_URL — cùng schema, cùng mã.
import { PrismaClient } from './generated/prisma/client.ts';

// Turso cài từ Vercel Marketplace có thể thêm tiền tố vào tên biến (vd STORAGE_TURSO_DATABASE_URL)
const env = (name: string) => process.env[name] || Object.entries(process.env).find(([k, v]) => v && k.endsWith('_' + name))?.[1];
export const tursoUrl = env('TURSO_DATABASE_URL');
export const tursoToken = env('TURSO_AUTH_TOKEN');

const adapter = tursoUrl
  ? new (await import('@prisma/adapter-libsql/web')).PrismaLibSql({ url: tursoUrl, authToken: tursoToken })
  : new (await import('@prisma/adapter-better-sqlite3')).PrismaBetterSqlite3({ url: process.env.DATABASE_URL ?? 'file:./dev.db' });

export const prisma = new PrismaClient({ adapter, transactionOptions: { maxWait: 10_000, timeout: 30_000 } }) // mặc định 5 s không đủ khi mỗi câu lệnh đi qua mạng;
