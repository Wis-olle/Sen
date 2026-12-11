// Điểm vào hàm Vercel: mọi /api/* đi vào đây (định tuyến ở scripts/vercel-build.mjs).
import { getRequestListener } from '@hono/node-server';
import { app } from './app.ts';

export default getRequestListener(app.fetch);
