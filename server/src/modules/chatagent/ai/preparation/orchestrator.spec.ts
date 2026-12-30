import { Test } from '@nestjs/testing'
import { PreparationOrchestrator } from './orchestrator'
import { RewriteStep } from './rewrite.step'
import { SubQuestionStep } from './sub-question.step'
import { ScopeShrinkStep } from './scope-shrink.step'
import { ExecutionMode } from '@/common/enums/execution-mode'
import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import { PrismaService } from '@/prisma/prisma.service'
import { LlmService } from '@/modules/infra/llm.provider'
import type { ProgressEmitter, ProgressEvent } from '../progress-emitter'

jest.mock('ai', () => ({ generateText: jest.fn().mockResolvedValue({ text: '' }) }))
jest.mock('@/modules/chatagent/prompts/render', () => ({ renderPrompt: jest.fn(() => '改写问题') }))

/**
 * 构造一个 spy emitter，记录所有 emit 调用
 */
function makeSpyEmitter(): { emitter: ProgressEmitter; calls: ProgressEvent[] } {
  const calls: ProgressEvent[] = []
  return {
    emitter: { emit: (e) => calls.push(e) },
    calls,
  }
}

describe('PreparationOrchestrator', () => {
  let orchestrator: PreparationOrchestrator
  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        PreparationOrchestrator, RewriteStep, SubQuestionStep, ScopeShrinkStep,
        { provide: LlmService, useValue: { getChatModel: jest.fn() } },
        { provide: PrismaService, useValue: {
          $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
          knowledgeScope: { findMany: async () => [
            { id: 'a', name: '产品', topics: [] }, { id: 'b', name: '财务', topics: [] },
          ] },
          document: { findMany: async () => [
            { id: 'd1', scopeId: 'a', topicId: null, title: '价格' },
            { id: 'd2', scopeId: 'b', topicId: null, title: '收款' },
          ] },
        } },
      ],
    }).compile()
    orchestrator = moduleRef.get(PreparationOrchestrator)
  })

  it('不传 emitter 时不报错（向后兼容）', async () => {
    await expect(orchestrator.prepare('产品价格', 'sess-1')).resolves.toBeDefined()
  })

  it('自动模式按顺序发射一次各步骤事件，执行计划透传第三步的候选范围', async () => {
    const { emitter, calls } = makeSpyEmitter()
    const plan = await orchestrator.prepare('产品 价格 是多少', 'sess-1', emitter, { chatMode: ChatQueryMode.AUTO_DOCUMENT })
    expect(plan.mode).toBe(ExecutionMode.RETRIEVAL)
    expect(plan.scopeRoute).toMatchObject({ applied: true, documentIds: ['d1'] })
    expect(calls.map((c) => c.step)).toEqual(['rewrite', 'subQuestion', 'scopeShrink', 'route'])
    expect(calls[2].payload).toMatchObject({ applied: true, candidateDocuments: 1 })
    expect(calls[3].payload).toEqual({ mode: ExecutionMode.RETRIEVAL })
  })

  it('emitter.emit 抛错时不中断 prepare', async () => {
    const throwingEmitter: ProgressEmitter = {
      emit: () => {
        throw new Error('boom')
      },
    }
    const plan = await orchestrator.prepare('产品价格是多少', 'sess-1', throwingEmitter)
    expect(plan).toBeDefined()
    expect(plan.question).toBe('产品价格是多少')
    expect(plan.mode).toBe(ExecutionMode.RETRIEVAL)
    expect(plan.rewritten).toBe('产品价格是多少')
  })

  it('问题太短（<5字）时 emit clarification + route=CLARIFICATION', async () => {
    const { emitter, calls } = makeSpyEmitter()
    const plan = await orchestrator.prepare('价格', 'sess-1', emitter)
    expect(calls.map((c) => c.step)).toEqual(['rewrite', 'subQuestion', 'scopeShrink', 'clarification', 'route'])
    expect(plan.scopeRoute).toBeUndefined()
    const clarEvent = calls.find((c) => c.step === 'clarification')
    expect(clarEvent?.payload).toEqual({ mode: 'CLARIFICATION', reason: 'too_short' })
    expect(plan.mode).toBe(ExecutionMode.CLARIFICATION)
    const routeEvent = calls.find((c) => c.step === 'route')!
    expect(routeEvent.payload).toEqual({ mode: 'CLARIFICATION' })
  })

  describe('chatMode 分流（三种问答模式）', () => {
    it('OPEN_CHAT → REACT_AGENT，且跳过 clarification（问题太短也尊重用户模式）', async () => {
      const { emitter, calls } = makeSpyEmitter()
      const plan = await orchestrator.prepare('价格', 'sess-1', emitter, {
        chatMode: ChatQueryMode.OPEN_CHAT,
      })
      expect(plan.mode).toBe(ExecutionMode.REACT_AGENT)
      expect(plan.chatMode).toBe(ChatQueryMode.OPEN_CHAT)
      // 问题 <5 字也不应触发 clarification（用户已显式选模式）
      expect(calls.some((c) => c.step === 'clarification')).toBe(false)
      const routeEvent = calls.find((c) => c.step === 'route')!
      expect(routeEvent.payload).toEqual({ mode: ExecutionMode.REACT_AGENT })
    })

    it('DOCUMENT → RETRIEVAL，并透传 selectedDocumentId', async () => {
      const { emitter, calls } = makeSpyEmitter()
      const plan = await orchestrator.prepare('产品价格是多少', 'sess-1', emitter, {
        chatMode: ChatQueryMode.DOCUMENT,
        selectedDocumentId: 'doc-abc',
      })
      expect(plan.mode).toBe(ExecutionMode.RETRIEVAL)
      expect(plan.chatMode).toBe(ChatQueryMode.DOCUMENT)
      expect(plan.selectedDocumentId).toBe('doc-abc')
      const routeEvent = calls.find((c) => c.step === 'route')!
      expect(routeEvent.payload).toEqual({ mode: ExecutionMode.RETRIEVAL })
    })

    it('AUTO_DOCUMENT → RETRIEVAL', async () => {
      const { emitter, calls } = makeSpyEmitter()
      const plan = await orchestrator.prepare('产品价格是多少', 'sess-1', emitter, {
        chatMode: ChatQueryMode.AUTO_DOCUMENT,
      })
      expect(plan.mode).toBe(ExecutionMode.RETRIEVAL)
      expect(plan.chatMode).toBe(ChatQueryMode.AUTO_DOCUMENT)
      expect(plan.selectedDocumentId).toBeUndefined()
      const routeEvent = calls.find((c) => c.step === 'route')!
      expect(routeEvent.payload).toEqual({ mode: ExecutionMode.RETRIEVAL })
    })

    it('不传 chatMode 时保持旧行为（问题太短 → CLARIFICATION）', async () => {
      const { emitter, calls } = makeSpyEmitter()
      const plan = await orchestrator.prepare('价格', 'sess-1', emitter)
      expect(plan.mode).toBe(ExecutionMode.CLARIFICATION)
      expect(plan.chatMode).toBeUndefined()
      expect(calls.some((c) => c.step === 'clarification')).toBe(true)
    })
  })
})
