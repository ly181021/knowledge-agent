import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import { ExecutionMode } from '@/common/enums/execution-mode'
import type { PrismaService } from '@/prisma/prisma.service'
import type { ProgressEvent } from '../progress-emitter'
import type { PlanContext } from './plan-context'
import { ScopeShrinkStep } from './scope-shrink.step'

function makeFixture() {
  const prisma = {
    $transaction: jest.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
    knowledgeScope: { findMany: jest.fn().mockResolvedValue([
      { id: 'a', name: '财务', topics: [] }, { id: 'b', name: '仓库', topics: [] },
    ]) },
    document: { findMany: jest.fn().mockResolvedValue([
      { id: 'd1', scopeId: 'a', topicId: null, title: '报销', tags: null, profile: null },
      { id: 'd2', scopeId: 'b', topicId: null, title: '库存', tags: [], profile: null },
    ]) },
  }
  const step = new ScopeShrinkStep(prisma as unknown as PrismaService)
  const ctx: PlanContext = {
    question: '报销 怎么办', sessionId: 's1', rewritten: '报销', subQuestions: ['报销'],
    mode: ExecutionMode.RETRIEVAL, chatMode: ChatQueryMode.AUTO_DOCUMENT,
  }
  const events: ProgressEvent[] = []
  const emitter = { emit: (event: ProgressEvent) => events.push(event) }
  return { prisma, step, ctx, events, emitter }
}

describe('ScopeShrinkStep', () => {
  it.each([
    [ChatQueryMode.DOCUMENT, 'USER_SELECTED'],
    [ChatQueryMode.OPEN_CHAT, 'TOOL_MODE'],
    [undefined, 'LEGACY_MODE'],
  ] as const)('%s 跳过且不读取目录', async (chatMode, reason) => {
    const { prisma, step, ctx, events, emitter } = makeFixture()
    ctx.chatMode = chatMode
    await step.execute(ctx, emitter)
    expect(ctx.scopeRoute).toBeUndefined()
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(events).toEqual([{
      step: 'scopeShrink', ts: expect.any(Number), payload: {
        skipped: true, applied: false, reason, confidence: 0,
        matchedScopes: [], matchedKeywords: [], durationMs: expect.any(Number),
      },
    }])
  })

  it('短题省去读库，记录一次全库决策且不返回文档数量', async () => {
    const { prisma, step, ctx, events, emitter } = makeFixture()
    ctx.question = '报销'
    await step.execute(ctx, emitter)
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(ctx.scopeRoute).toMatchObject({ applied: false, reason: 'SHORT_QUERY' })
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({ skipped: false, reason: 'SHORT_QUERY' })
    expect(events[0].payload).not.toHaveProperty('totalDocuments')
  })

  it('从同一快照批量读取已索引文档和画像，只发送一次摘要，下一轮重新读库', async () => {
    const { prisma, step, ctx, events, emitter } = makeFixture()
    await step.execute(ctx, emitter)
    expect(prisma.$transaction).toHaveBeenCalledWith([expect.any(Promise), expect.any(Promise)], { isolationLevel: 'RepeatableRead' })
    expect(prisma.document.findMany).toHaveBeenCalledWith({
      where: { status: 'INDEXED' }, select: expect.objectContaining({ profile: { select: { topics: true } } }),
    })
    expect(ctx.scopeRoute).toMatchObject({ applied: true, documentIds: ['d1'], scopeScores: expect.any(Array) })
    expect(events).toEqual([{
      step: 'scopeShrink', ts: expect.any(Number), payload: {
        skipped: false, applied: true, reason: 'APPLIED', confidence: 1, matchedScopes: ['财务'],
        matchedKeywords: ['报销'], totalDocuments: 2, candidateDocuments: 1, durationMs: expect.any(Number),
      },
    }])

    prisma.document.findMany.mockResolvedValueOnce([])
    await step.execute(ctx, emitter)
    expect(events).toHaveLength(2)
    expect(events[1].payload).toMatchObject({ applied: false, reason: 'NO_CATALOG', totalDocuments: 0, candidateDocuments: 0 })
    expect(ctx.scopeRoute?.documentIds).toBeUndefined()
  })

  it('目录异常清除旧范围，标记失败后继续检索', async () => {
    const { prisma, step, ctx, events, emitter } = makeFixture()
    await step.execute(ctx)
    prisma.$transaction.mockRejectedValueOnce(new Error('目录读取超时'))
    await step.execute(ctx, emitter)
    expect(ctx.scopeRoute?.documentIds).toBeUndefined()
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({ applied: false, skipped: false, error: true, reason: 'ROUTE_ERROR' })
    expect(events[0].payload).not.toHaveProperty('totalDocuments')
  })

  it('发射器异常不影响候选文档', async () => {
    const { step, ctx } = makeFixture()
    await step.execute(ctx, { emit: () => { throw new Error('流已关闭') } })
    expect(ctx.scopeRoute?.documentIds).toEqual(['d1'])
  })
})
