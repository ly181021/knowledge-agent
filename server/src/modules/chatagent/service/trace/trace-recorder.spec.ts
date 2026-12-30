import { TraceRecorder } from './trace-recorder'
import type { PrismaService } from '@/prisma/prisma.service'
import type { ProgressEvent } from '@/modules/chatagent/ai/progress-emitter'
import type { ScopeRouteReason } from '@/modules/chatagent/ai/preparation/scope-routing'

describe('TraceRecorder.recordScopeRoute', () => {
  it.each<[ScopeRouteReason, string]>([
    ['SHORT_QUERY', 'LOW_CONFIDENCE'],
    ['WEAK_MATCH', 'LOW_CONFIDENCE'],
    ['UNCOVERED_SUBQUERY', 'LOW_CONFIDENCE'],
    ['NO_CATALOG', 'FULL'],
    ['NO_CANDIDATES', 'FULL'],
    ['NO_REDUCTION', 'FULL'],
    ['ROUTE_ERROR', 'FAILED'],
  ])('自动评估走全库时仍按原因 %s 写入 %s', async (reason, status) => {
    const createTrace = jest.fn().mockResolvedValue({})
    const recorder = new TraceRecorder({ knowledgeRouteTrace: { create: createTrace } } as never)
    await recorder.recordScopeRoute('e1', 's1', '报销', '差旅报销', {
      applied: false, reason, confidence: 0, scopeScores: [], matchedKeywords: [], durationMs: 0,
    })
    expect(createTrace).toHaveBeenCalledTimes(1)
    expect(createTrace).toHaveBeenCalledWith({
      data: {
        type: 'primary', traceId: 'e1', sessionId: 's1', question: '报销', rewriteQuestion: '差旅报销',
        status, confidence: 0, scopeScores: [],
      },
    })
  })
})

describe('TraceRecorder.recordStage', () => {
  it('正常事件：写 TraceStage，state=done，payload 存 output', async () => {
    const created = jest.fn().mockResolvedValue({})
    const prisma = { traceStage: { create: created } } as unknown as PrismaService
    const recorder = new TraceRecorder(prisma)
    const event: ProgressEvent = {
      step: 'rewrite',
      ts: 1000,
      payload: { from: 'a', to: 'b', skipped: false, durationMs: 50 },
    }
    recorder.recordStage('sess-1', 'ex-1', event)
    // fire-and-forget：create 被调用即可
    expect(created).toHaveBeenCalledTimes(1)
    const arg = created.mock.calls[0][0].data
    expect(arg.sessionId).toBe('sess-1')
    expect(arg.exchangeId).toBe('ex-1')
    expect(arg.stage).toBe('rewrite')
    expect(arg.state).toBe('done')
    expect(arg.output).toEqual({ from: 'a', to: 'b', skipped: false, durationMs: 50 })
    expect(arg.durationMs).toBe(50)
    expect(arg.endedAt).toBeInstanceOf(Date)
  })

  it('skipped 事件：state=skipped', () => {
    const created = jest.fn().mockResolvedValue({})
    const prisma = { traceStage: { create: created } } as unknown as PrismaService
    const recorder = new TraceRecorder(prisma)
    const event: ProgressEvent = { step: 'scopeShrink', ts: 1, payload: { skipped: true } }
    recorder.recordStage('sess-1', 'ex-1', event)
    expect(created.mock.calls[0][0].data.state).toBe('skipped')
  })

  it('error 事件：state=error（优先于 skipped）', () => {
    const created = jest.fn().mockResolvedValue({})
    const prisma = { traceStage: { create: created } } as unknown as PrismaService
    const recorder = new TraceRecorder(prisma)
    const event: ProgressEvent = { step: 'rewrite', ts: 1, payload: { skipped: true, error: true } }
    recorder.recordStage('sess-1', 'ex-1', event)
    expect(created.mock.calls[0][0].data.state).toBe('error')
  })

  it('DB 写失败时不抛错（fire-and-forget）', async () => {
    const create = jest.fn().mockRejectedValue(new Error('db down'))
    const warn = jest.fn()
    const prisma = { traceStage: { create } } as unknown as PrismaService
    const recorder = new TraceRecorder(prisma)
    ;(recorder as unknown as { logger: { warn: jest.Mock; log: jest.Mock; debug: jest.Mock } }).logger = { warn, log: jest.fn(), debug: jest.fn() }
    const event: ProgressEvent = { step: 'rewrite', ts: 1, payload: {} }
    expect(() => recorder.recordStage('sess-1', 'ex-1', event)).not.toThrow()
    // 等微任务跑完 catch
    await new Promise((r) => setTimeout(r, 10))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('recordStage failed'))
  })

  it('exchangeId 为 null 时也能写', () => {
    const created = jest.fn().mockResolvedValue({})
    const prisma = { traceStage: { create: created } } as unknown as PrismaService
    const recorder = new TraceRecorder(prisma)
    recorder.recordStage('sess-1', null, { step: 'route', ts: 1, payload: { mode: 'RETRIEVAL' } })
    expect(created.mock.calls[0][0].data.exchangeId).toBeNull()
  })
})
