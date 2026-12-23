import { expect, test } from 'vitest';
import request from 'supertest';
import { app } from '../app';

// DATABASE_URL 재지정과 DB 연결 종료는 setup.ts가 맡는다.

test('GET /api/health는 200과 ok: true를 반환한다', async () => {
  const res = await request(app).get('/api/health');

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ok: true });
});
