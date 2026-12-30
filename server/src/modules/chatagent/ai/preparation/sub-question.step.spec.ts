import { SubQuestionStep } from './sub-question.step'
import type { ProgressEmitter, ProgressEvent } from '../progress-emitter'
import type { PlanContext } from './plan-context'
import { ExecutionMode } from '@/common/enums/execution-mode'
import { LlmService } from '@/modules/infra/llm.provider'
import { generateText } from 'ai'

jest.mock('ai', () => ({ generateText: jest.fn() }))
jest.mock('@/modules/chatagent/prompts/render', () => ({ renderPrompt: jest.fn(() => '拆分问题') }))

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

describe('SubQuestionStep', () => {
  async function runSubQuestionStep(modelOutput: string) {
    const llm = { getChatModel: jest.fn() } as unknown as LlmService
    const { emitter, calls } = makeSpyEmitter()
    const ctx: PlanContext = {
      question: '如何报销和申领发票', sessionId: 's1', rewritten: '报销 发票',
      subQuestions: [], mode: ExecutionMode.RETRIEVAL,
    }
    const generateTextMock = generateText as jest.Mock
    generateTextMock.mockResolvedValueOnce({ text: modelOutput })
    await new SubQuestionStep(llm).execute(ctx, emitter)
    expect(generateText).toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    expect(calls[0].payload.questions).toEqual(ctx.subQuestions)
    return calls[0].payload
  }

  it.each(['[]', '["报销", 3]', '["报销", "  "]', '["a", "b", "c", "d", null]'])(
    '整组校验失败时退回改写后的单题：%s', async (modelOutput) => {
      expect(await runSubQuestionStep(modelOutput)).toEqual({ questions: ['报销 发票'], skipped: true })
    },
  )

  it('合法拆题去除首尾空白并只保留前四题', async () => {
    expect(await runSubQuestionStep('[" 报销 ", " 发票", "预算 ", "金额", "流程"]')).toEqual({
      questions: ['报销', '发票', '预算', '金额'], skipped: false,
    })
  })

  it('问题无连词时跳过拆分，emit skipped=true', async () => {
    const llm = { getChatModel: jest.fn() } as unknown as LlmService
    const step = new SubQuestionStep(llm)
    const { emitter, calls } = makeSpyEmitter()
    // 产品价格 不含 和/与/以及/、/或
    const ctx: PlanContext = {
      question: '产品价格',
      sessionId: 's1',
      rewritten: '产品价格',
      subQuestions: [] as string[],
      mode: ExecutionMode.RETRIEVAL,
    }
    await step.execute(ctx, emitter)
    const sqEvent = calls.find((c) => c.step === 'subQuestion')
    expect(sqEvent).toBeDefined()
    expect(sqEvent!.payload).toMatchObject({ skipped: true })
  })
})
