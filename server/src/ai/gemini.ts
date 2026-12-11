// Gọi Gemini qua REST (fetch có sẵn trong Node, không thêm SDK). Khóa: GEMINI_API_KEY.
// Đầu ra JSON ép theo JSON Schema (generationConfig.responseJsonSchema) để parse chắc chắn.
// Model chính quá tải/quá lâu → tự chuyển sang model kia, vì một hàm trên Vercel chỉ sống 300 s.
import { prisma } from '../db.ts';
import { CONFIG } from '../domain/config.ts';
import { fail, shortId } from '../http.ts';
import { getSettings } from '../services/settings.ts';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const geminiConfigured = () => Boolean(process.env.GEMINI_API_KEY);

export type AiUsage = { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number };
export type GeminiOpts = { system: string; prompt: string; schema?: object; temperature?: number; timeoutMs?: number; fast?: boolean; thinking?: 'low' | 'high'; history?: Array<{ role: 'user' | 'model'; text: string }> };

const STUDENT_MSG = 'Hệ thống AI đang quá tải hoặc tạm nghỉ, bạn thử lại sau ít phút. Các bài đã có vẫn học được.';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Một lời gọi generateContent. Mỗi model thử tối đa 2 lần khi 429/5xx; hết thì sang model dự phòng. */
export async function gemini(opts: GeminiOpts): Promise<{ text: string; usage: AiUsage }> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw fail(502, 'AI_UPSTREAM_ERROR', STUDENT_MSG, { devHint: 'Chưa có GEMINI_API_KEY (server/.env hoặc biến môi trường trên Vercel)' });
  const { model, fastModel } = await getSettings();
  const chain = [...new Set(opts.fast ? [fastModel, CONFIG.ai.spareModel, model] : [model, fastModel, CONFIG.ai.spareModel])];
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: [...(opts.history ?? []).map((h) => ({ role: h.role, parts: [{ text: h.text }] })), { role: 'user', parts: [{ text: opts.prompt }] }],
    generationConfig: {
      temperature: opts.temperature ?? 0.4,
      ...(opts.thinking ? { thinkingConfig: { thinkingLevel: opts.thinking } } : {}),
      ...(opts.schema ? { responseMimeType: 'application/json', responseJsonSchema: opts.schema } : {}),
    },
  });
  let lastErr = '';
  for (const m of chain) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(3000);
      let res: Response;
      let j: any;
      try {
        res = await fetch(`${BASE}/${m}:generateContent`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body,
          signal: AbortSignal.timeout(opts.fast ? 25_000 : m !== model ? 60_000 : opts.timeoutMs ?? 110_000),
        });
        j = await res.json().catch(() => ({}));
      } catch (e) {
        lastErr = `${m}: ${(e as Error).message}`;
        if ((e as Error).name === 'TimeoutError') break; // chờ thêm một lượt nữa là quá hạn hàm → đổi model luôn
        continue;
      }
      if (res.ok) {
        const cand = j.candidates?.[0];
        const text = (cand?.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? '').join('');
        if (!text) { lastErr = `${m}: không có nội dung (${cand?.finishReason ?? j.promptFeedback?.blockReason ?? '?'})`; continue; }
        const u = j.usageMetadata ?? {};
        const inputTokens = u.promptTokenCount ?? 0;
        const outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
        const { inPerM, outPerM } = CONFIG.ai.price;
        return { text, usage: { model: j.modelVersion ?? m, inputTokens, outputTokens, cacheReadTokens: u.cachedContentTokenCount ?? 0, costUsd: (inputTokens * inPerM + outputTokens * outPerM) / 1e6 } };
      }
      lastErr = `${m} HTTP ${res.status}: ${j.error?.message ?? ''}`;
      if (res.status !== 429 && res.status < 500) break; // lỗi cấu hình/model không tồn tại: thử lại cũng vậy → sang model kia
    }
    console.warn(`[gemini] bỏ ${m}: ${lastErr.slice(0, 200)}`);
  }
  throw fail(502, 'AI_UPSTREAM_ERROR', STUDENT_MSG, { devHint: `Gemini lỗi trên mọi model: ${lastErr}` });
}

export async function geminiJson<T>(opts: GeminiOpts & { schema: object }): Promise<{ data: T; usage: AiUsage }> {
  const { text, usage } = await gemini(opts);
  try { return { data: JSON.parse(text) as T, usage }; }
  catch { throw fail(502, 'AI_UPSTREAM_ERROR', STUDENT_MSG, { devHint: `Gemini trả JSON hỏng: ${text.slice(0, 200)}` }); }
}

/** Chặn trước mỗi lần gọi: hạn mức tiền cả hệ thống và số lượt của riêng sinh viên, tính trong 24 giờ qua. */
export async function checkBudget(studentId: string | null) {
  const s = await getSettings();
  const since = { gte: new Date(Date.now() - 86_400_000) };
  const [spent, mine] = await Promise.all([
    prisma.aiCall.aggregate({ _sum: { costUsd: true }, where: { at: since } }),
    studentId ? prisma.aiCall.count({ where: { at: since, studentId } }) : 0,
  ]);
  if ((spent._sum.costUsd ?? 0) >= s.dailyBudgetUsd) throw fail(429, 'AI_BUDGET_EXCEEDED', 'Hệ thống đã dùng hết hạn mức AI hôm nay, mai bạn quay lại nhé.');
  if (mine >= s.callsPerStudentPerDay) throw fail(429, 'AI_BUDGET_EXCEEDED', `Bạn đã dùng hết ${s.callsPerStudentPerDay} lượt AI trong 24 giờ.`);
}

/** Gọi AI và ghi nhật ký AiCall (thành công lẫn thất bại) — dùng cho mọi tác vụ trừ bài học (lesson.ts tự ghi). */
export async function loggedAi<T>(task: string, studentId: string | null, promptVersion: string, run: () => Promise<{ usage: AiUsage } & T>): Promise<T & { usage: AiUsage }> {
  await checkBudget(studentId);
  const t0 = Date.now();
  try {
    const out = await run();
    await prisma.aiCall.create({ data: { id: shortId('ai'), studentId, task, provider: 'gemini', promptVersion, durationMs: Date.now() - t0, ok: true, ...out.usage } });
    return out;
  } catch (e) {
    const hint = (e as any)?.extra?.devHint ?? (e as Error).message;
    await prisma.aiCall.create({ data: { id: shortId('ai'), studentId, task, provider: 'gemini', model: '-', promptVersion, durationMs: Date.now() - t0, ok: false, error: String(hint) } });
    throw e;
  }
}
