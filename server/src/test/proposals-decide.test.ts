import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import request from 'supertest';
import { app } from '../app';
import { getTestPrismaClient } from './client';

// 같은 제안에 결정 요청이 동시에 들어와도 한 번만 반영되는지 확인한다.
// 테스트마다 새 사용자를 만들어 다른 데이터와 섞이지 않게 한다.

const prisma = getTestPrismaClient();

type Decision = '수락' | '기각';

async function signUp() {
  const email = `decide-${randomUUID()}@test.local`;
  const password = randomUUID();
  const agent = request.agent(app);

  const registered = await agent
    .post('/api/auth/register')
    .send({ email, password });
  expect(registered.status).toBe(201);

  const loggedIn = await agent.post('/api/auth/login').send({ email, password });
  expect(loggedIn.status).toBe(200);

  return { agent, userId: registered.body.user.id as string };
}

type Agent = Awaited<ReturnType<typeof signUp>>['agent'];

function createWiki(userId: string, title: string) {
  return prisma.wikiNode.create({
    data: {
      userId,
      title,
      summary: '이전 요약',
      content: '이전 본문',
      topics: [],
      tags: [],
      categories: [],
      hiddenTags: [],
      hiddenCategories: [],
      latestVersion: 1,
    },
  });
}

function createUpdateProposal(userId: string, targetNodeId: string) {
  return prisma.proposal.create({
    data: {
      userId,
      type: '갱신',
      targetNodeId,
      action: '요약 갱신',
      reason: '테스트',
      proposalHash: randomUUID(),
      baseNodeVersion: 1,
      changePayload: { after: { summary: '새 요약', content: '새 본문' } },
    },
  });
}

function createNewNodeProposal(userId: string, extra: Record<string, string | string[]> = {}) {
  return prisma.proposal.create({
    data: {
      userId,
      type: '추가',
      action: '새 위키 추가',
      reason: '테스트',
      proposalHash: randomUUID(),
      draftPayload: { title: '새 위키', summary: '요약', content: '본문', ...extra },
    },
  });
}

/**
 * 두 결정 요청이 실제로 겹치게 만든다.
 * 제안 행을 먼저 잠그고 요청을 보내면, 두 요청 모두 "아직 결정 안 됨" 검사를 통과한 뒤
 * 상태를 바꾸는 UPDATE에서 멈춘다. 둘 다 멈춘 것을 확인하고 잠금을 푼다.
 */
async function decideAtOnce(agent: Agent, proposalId: string, decisions: [Decision, Decision]) {
  const responses = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM proposals WHERE id = ${proposalId} FOR UPDATE`;

      const pending = decisions.map((action) =>
        agent
          .post(`/api/proposals/${proposalId}/decide`)
          .send({ action })
          .then((res) => res),
      );

      await expect
        .poll(
          async () => {
            const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND query LIKE '%"proposals"%'`;
            return row.waiting;
          },
          { timeout: 4000, interval: 20 },
        )
        .toBe(2);

      return { pending };
    },
    { timeout: 10000 },
  );

  return Promise.all(responses.pending);
}

const statuses = (responses: { status: number }[]) => responses.map((r) => r.status).sort();

test('갱신 제안을 동시에 두 번 수락하면 한 번만 반영된다', async () => {
  const { agent, userId } = await signUp();
  const wiki = await createWiki(userId, '갱신 대상');
  const proposal = await createUpdateProposal(userId, wiki.id);

  const responses = await decideAtOnce(agent, proposal.id, ['수락', '수락']);

  expect(statuses(responses)).toEqual([200, 409]);

  const after = await prisma.wikiNode.findUniqueOrThrow({
    where: { id: wiki.id },
    include: { versions: true },
  });
  expect(after.summary).toBe('새 요약');
  expect(after.latestVersion).toBe(2);
  expect(after.versions.map((v) => v.version)).toEqual([2]);
});

test('추가 제안을 동시에 두 번 수락해도 위키는 하나만 생긴다', async () => {
  const { agent, userId } = await signUp();
  const proposal = await createNewNodeProposal(userId);

  const responses = await decideAtOnce(agent, proposal.id, ['수락', '수락']);

  expect(statuses(responses)).toEqual([200, 409]);
  expect(await prisma.wikiNode.count({ where: { userId } })).toBe(1);
});

test('수락과 기각이 동시에 들어오면 먼저 처리된 결정만 남는다', async () => {
  const { agent, userId } = await signUp();
  const wiki = await createWiki(userId, '수락·기각 경쟁');
  const proposal = await createUpdateProposal(userId, wiki.id);

  const [accepted, rejected] = await decideAtOnce(agent, proposal.id, ['수락', '기각']);

  expect(statuses([accepted, rejected])).toEqual([200, 409]);

  const acceptWon = accepted.status === 200;
  const after = await prisma.proposal.findUniqueOrThrow({ where: { id: proposal.id } });
  const wikiAfter = await prisma.wikiNode.findUniqueOrThrow({ where: { id: wiki.id } });

  expect(after.status).toBe(acceptWon ? '반영됨' : '기각됨');
  expect(after.decisionAction).toBe(acceptWon ? '수락' : '기각');
  expect(wikiAfter.latestVersion).toBe(acceptWon ? 2 : 1);
  expect(rejected.status).toBe(acceptWon ? 409 : 200);
});

test('반영 도중 실패하면 만들던 위키와 제안 상태가 모두 되돌아간다', async () => {
  const { agent, userId } = await signUp();
  const target = await createWiki(userId, '연결 대상');
  // 원문 근거가 없는 연결이라, 새 위키를 만든 다음 단계에서 실패한다.
  const proposal = await createNewNodeProposal(userId, {
    connectionTargetNodeId: target.id,
    connectionReason: '같은 주제',
    connectionRelationType: '연관',
    connectionTags: ['테스트'],
  });

  const res = await agent
    .post(`/api/proposals/${proposal.id}/decide`)
    .send({ action: '수락' });

  expect(res.status).toBe(409);
  expect(res.body.error).toContain('원문 근거');

  const nodes = await prisma.wikiNode.findMany({ where: { userId } });
  expect(nodes.map((n) => n.id)).toEqual([target.id]);
  expect(nodes[0].latestVersion).toBe(1);

  const after = await prisma.proposal.findUniqueOrThrow({ where: { id: proposal.id } });
  expect(after.status).toBe('제안됨');
});
