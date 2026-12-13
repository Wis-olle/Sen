// Cài đặt quản trị đổi được lúc chạy (màn Cấu hình AI). Thiếu trong CSDL thì lấy biến môi trường, rồi CONFIG.
import { prisma } from '../db.ts';
import { CONFIG } from '../domain/config.ts';
import { fail } from '../http.ts';

export type Settings = { model: string; fastModel: string; dailyBudgetUsd: number; callsPerStudentPerDay: number; allowRegister: boolean };

export const defaults = (): Settings => ({
  model: process.env.GEMINI_MODEL || CONFIG.ai.model,
  fastModel: process.env.GEMINI_FAST_MODEL || CONFIG.ai.fastModel,
  dailyBudgetUsd: CONFIG.ai.dailyBudgetUsd,
  callsPerStudentPerDay: CONFIG.ai.callsPerStudentPerDay,
  allowRegister: true,
});

export async function getSettings(): Promise<Settings> {
  const row = await prisma.setting.findUnique({ where: { id: 'app' } });
  return { ...defaults(), ...((row?.value as Partial<Settings>) ?? {}) };
}

export async function updateSettings(patch: Record<string, unknown>): Promise<Settings> {
  const next: Partial<Settings> = {};
  for (const k of ['model', 'fastModel'] as const) if (patch[k] !== undefined) {
    const v = String(patch[k]).trim();
    if (!/^[a-z0-9][a-z0-9.-]{2,60}$/.test(v)) throw fail(400, 'VALIDATION_ERROR', 'Tên model chỉ gồm chữ thường, số, dấu chấm và gạch ngang');
    next[k] = v;
  }
  const num = (k: 'dailyBudgetUsd' | 'callsPerStudentPerDay', max: number) => {
    if (patch[k] === undefined) return;
    const v = Number(patch[k]);
    if (!Number.isFinite(v) || v < 0 || v > max) throw fail(400, 'VALIDATION_ERROR', `Giá trị phải từ 0 đến ${max}`);
    next[k] = v;
  };
  num('dailyBudgetUsd', 100);
  num('callsPerStudentPerDay', 1000);
  if (patch.allowRegister !== undefined) next.allowRegister = Boolean(patch.allowRegister);
  const merged = { ...(await getSettings()), ...next };
  await prisma.setting.upsert({ where: { id: 'app' }, update: { value: merged }, create: { id: 'app', value: merged } });
  return merged;
}
