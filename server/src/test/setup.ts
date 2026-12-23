// 반드시 첫 번째 import여야 한다. DATABASE_URL을 TEST_DATABASE_URL로 바꾼 뒤에
// db-pool과 Prisma가 로드되어야 한다. 값을 쓰지 않는 이름 import는 변환 과정에서
// 제거되므로 부수 효과 import로 둔다.
import './env';
import { beforeAll, afterAll } from 'vitest';
import { getTestPrismaClient } from './client';
import { db } from '../db';
import { pool as pgPool } from '../db-pool';

// setupFiles는 테스트 파일마다 실행된다. DB 연결을 여닫는 일은 여기서만 한다.
// (pg Pool은 두 번 닫으면 오류가 나므로 각 테스트 파일에서는 닫지 않는다.)

beforeAll(async () => {
  await getTestPrismaClient().$connect();
});

afterAll(async () => {
  await getTestPrismaClient().$disconnect();
  await db.$disconnect();
  await pgPool.end();
});
