import { RetrievalExecutor } from './retrieval.executor'
import type { RagService } from '@/modules/chatagent/rag/rag.service'
import type { SummaryMemory } from '@/modules/chatagent/memory/summary.memory'
import type { ConversationExecutionPlan } from '../execution-plan'
import type { ProgressEmitter, ProgressEvent } from '../progress-emitter'
import { ExecutionMode } from '@/common/enums/execution-mode'
import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import { BadRequestException } from '@nestjs/common'

function makeSpyEmitter(): { emitter: ProgressEmitter; calls: ProgressEvent[] } {
  const calls: ProgressEvent[] = []
  return { emitter: { emit: (e) => calls.push(e) }, calls }
}

describe('RetrievalExecutor', () => {
  it('检索完成后 emit retrieval 带通道统计 + topK', async () => {
    const ragResult = {
      evidence: '[1] 证据',
      citations: [{ chunkId: 'c1', documentId: 'd1', content: '证据', score: 0.9, rank: 0 }],
      channels: [
        { channel: 'vector', recalled: 8, accepted: 3, durationMs: 50 },
        { channel: 'keyword', recalled: 5, accepted: 2, durationMs: 30 },
      ],
      results: [],
      fallback: true,
      fallbackQuestionIndexes: [0],
      durationMs: 73,
    }
    const rag = { retrieve: jest.fn().mockResolvedValue(ragResult) } as unknown as RagService
    const memory = { load: jest.fn().mockResolvedValue([]) } as unknown as SummaryMemory
    const executor = new RetrievalExecutor(rag, memory)

    const plan: ConversationExecutionPlan = {
      sessionId: 's1',
      question: '价格',
      rewritten: '产品价格',
      subQuestions: ['产品价格'],
      mode: ExecutionMode.RETRIEVAL,
      chatMode: ChatQueryMode.AUTO_DOCUMENT,
      scopeRoute: {
        applied: true, reason: 'APPLIED', confidence: 1, matchedKeywords: ['价格'],
        scopeScores: [], documentIds: ['d1', 'd2'], durationMs: 4,
      },
    }
    const { emitter, calls } = makeSpyEmitter()
    await executor.prepare(plan, emitter)

    expect(rag.retrieve).toHaveBeenCalledWith('产品价格', ['产品价格'], { documentIds: ['d1', 'd2'], allowScopeFallback: true })
    expect(calls).toHaveLength(1)
    expect(calls[0].step).toBe('retrieval')
    const payload = calls[0].payload
    expect(payload).toMatchObject({ fallback: true, fallbackQuestionIndexes: [0], durationMs: 73 })
    expect(payload).not.toHaveProperty('documentIds')
    // 显式断言 channel→name 字段重命名 + 完整 payload 形状
    expect(payload.channels).toEqual([
      expect.objectContaining({ name: 'vector', recalled: 8, accepted: 3, durationMs: 50 }),
      expect.objectContaining({ name: 'keyword', recalled: 5, accepted: 2, durationMs: 30 }),
    ])
    expect(payload.fusedCount).toBe(0)
    expect(payload.topK).toBe(1)
  })

  it('不传 emitter 不报错（向后兼容）', async () => {
    const rag = { retrieve: jest.fn().mockResolvedValue({ evidence: '', citations: [], channels: [], results: [] }) } as unknown as RagService
    const memory = { load: jest.fn().mockResolvedValue([]) } as unknown as SummaryMemory
    const executor = new RetrievalExecutor(rag, memory)
    const plan = { sessionId: 's1', question: 'q', rewritten: 'q', subQuestions: ['q'], mode: ExecutionMode.RETRIEVAL } as ConversationExecutionPlan
    await expect(executor.prepare(plan)).resolves.toBeDefined()
  })

  it('emitter.emit 抛错时不中断检索', async () => {
    const rag = { retrieve: jest.fn().mockResolvedValue({ evidence: '', citations: [], channels: [], results: [] }) } as unknown as RagService
    const memory = { load: jest.fn().mockResolvedValue([]) } as unknown as SummaryMemory
    const executor = new RetrievalExecutor(rag, memory)
    const throwingEmitter: ProgressEmitter = { emit: () => { throw new Error('boom') } }
    const plan = { sessionId: 's1', question: 'q', rewritten: 'q', subQuestions: ['q'], mode: ExecutionMode.RETRIEVAL } as ConversationExecutionPlan
    const ctx = await executor.prepare(plan, throwingEmitter)
    expect(ctx).toBeDefined()
    // 检索仍完成，citations 是空数组
    expect(ctx.citations).toEqual([])
  })

  describe('chatMode 文档过滤透传', () => {
    const autoScopeRoute: NonNullable<ConversationExecutionPlan['scopeRoute']> = {
      applied: true, reason: 'APPLIED', confidence: 1, matchedKeywords: [],
      scopeScores: [], documentIds: ['自动候选'], durationMs: 1,
    }

    it('DOCUMENT 模式手选优先，忽略自动范围及补查权限', async () => {
      const rag = {
        retrieve: jest.fn().mockResolvedValue({ evidence: '', citations: [], channels: [], results: [] }),
      } as unknown as RagService
      const memory = { load: jest.fn().mockResolvedValue([]) } as unknown as SummaryMemory
      const executor = new RetrievalExecutor(rag, memory)

      const plan: ConversationExecutionPlan = {
        sessionId: 's1',
        question: '价格',
        rewritten: '产品价格',
        subQuestions: ['产品价格'],
        mode: ExecutionMode.RETRIEVAL,
        chatMode: ChatQueryMode.DOCUMENT,
        selectedDocumentId: 'doc-xyz',
        scopeRoute: autoScopeRoute,
      }
      await executor.prepare(plan)
      expect(rag.retrieve).toHaveBeenCalledWith('产品价格', ['产品价格'], { documentIds: ['doc-xyz'] })
    })

    it('内部计划缺少手选 ID 时直接拒绝', async () => {
      const rag = { retrieve: jest.fn() } as unknown as RagService
      const memory = { load: jest.fn() } as unknown as SummaryMemory
      await expect(new RetrievalExecutor(rag, memory).prepare({
        sessionId: 's1', question: 'q', rewritten: 'q', subQuestions: ['q'], mode: ExecutionMode.RETRIEVAL,
        chatMode: ChatQueryMode.DOCUMENT, scopeRoute: autoScopeRoute,
      })).rejects.toBeInstanceOf(BadRequestException)
      expect(rag.retrieve).not.toHaveBeenCalled()
      expect(memory.load).not.toHaveBeenCalled()
    })

    it.each([
      { scenario: '旧计划', chatMode: undefined, scopeRoute: undefined },
      { scenario: '内部未传模式', chatMode: undefined, scopeRoute: autoScopeRoute },
      { scenario: '无决策', chatMode: ChatQueryMode.AUTO_DOCUMENT, scopeRoute: undefined },
      { scenario: '未应用', chatMode: ChatQueryMode.AUTO_DOCUMENT, scopeRoute: { ...autoScopeRoute, applied: false } },
      { scenario: '候选为空', chatMode: ChatQueryMode.AUTO_DOCUMENT, scopeRoute: { ...autoScopeRoute, documentIds: [] } },
    ])('$scenario 走全库且关闭补查', async ({ chatMode, scopeRoute }) => {
      const rag = {
        retrieve: jest.fn().mockResolvedValue({ evidence: '', citations: [], channels: [], results: [] }),
      } as unknown as RagService
      const memory = { load: jest.fn().mockResolvedValue([]) } as unknown as SummaryMemory
      const executor = new RetrievalExecutor(rag, memory)

      const plan: ConversationExecutionPlan = {
        sessionId: 's1',
        question: 'q',
        rewritten: 'q',
        subQuestions: ['q'],
        mode: ExecutionMode.RETRIEVAL,
        chatMode, scopeRoute,
      }
      await executor.prepare(plan)
      expect(rag.retrieve).toHaveBeenCalledWith('q', ['q'], { documentIds: undefined })
    })
  })
})
