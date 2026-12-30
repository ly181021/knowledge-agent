import { describe, it, expect } from 'vitest'
import { traceStagesToThinkingSteps, type TraceStageLike } from '../trace-transform'

describe('traceStagesToThinkingSteps', () => {
  it('把 TraceStage[] 转成 ThinkingStep[]，保留时间和阶段输出', () => {
    const stages = [
      { stage: 'route', state: 'done', output: { mode: 'RETRIEVAL' }, startedAt: new Date('2026-07-29T10:00:02Z'), durationMs: 1 },
      { stage: 'rewrite', state: 'done', output: { from: 'a', to: 'b', skipped: false }, startedAt: new Date('2026-07-29T10:00:00Z'), durationMs: 50 },
    ]
    const steps = traceStagesToThinkingSteps(stages as unknown as TraceStageLike[])
    expect(steps).toHaveLength(2)
    expect(steps[0]!.step).toBe('rewrite')
    expect(steps[1]!.step).toBe('route')
    expect(steps[0]!.payload).toEqual({ from: 'a', to: 'b', skipped: false })
    expect(steps[0]!.ts).toBe(new Date('2026-07-29T10:00:00Z').getTime())
  })

  it('同毫秒或异步写入逆序时，收缩仍在拆题之后、路由之前', () => {
    const insertOrder = ['route', 'subQuestion', 'rewrite', 'scopeShrink', 'retrieval']
    const stages = insertOrder.map((stage, index) => ({
      stage, state: 'done', output: {}, startedAt: new Date(index < 3 ? 1000 : 1001),
    }))
    const steps = traceStagesToThinkingSteps(stages)
    expect(steps.map(item => item.step)).toEqual(['rewrite', 'subQuestion', 'scopeShrink', 'route', 'retrieval'])
    expect(steps[2]!.ts).toBe(1001)
    expect(steps[3]!.ts).toBe(1000)
  })

  it('保留历史跳过记录、可选的澄清和扩展阶段，缺失的步骤保持缺失', () => {
    const steps = traceStagesToThinkingSteps([
      { stage: 'route', state: 'done', output: {}, startedAt: new Date(1001) },
      { stage: 'clarification', state: 'done', output: {}, startedAt: new Date(1001) },
      { stage: 'scopeShrink', state: 'skipped', output: { skipped: true }, startedAt: new Date(1001) },
      { stage: '历史扩展', state: 'done', output: {}, startedAt: new Date(1000) },
    ])
    expect(steps.map(item => item.step)).toEqual(['历史扩展', 'scopeShrink', 'clarification', 'route'])
    expect(steps[1]!.payload).toEqual({ skipped: true })
  })

  it('过滤掉 stage 为空的行', () => {
    const stages = [
      { stage: 'rewrite', state: 'done', output: {}, startedAt: new Date(), durationMs: null },
      { stage: '', state: 'done', output: {}, startedAt: new Date(), durationMs: null },
    ]
    const steps = traceStagesToThinkingSteps(stages as unknown as TraceStageLike[])
    expect(steps).toHaveLength(1)
    expect(steps[0]!.step).toBe('rewrite')
  })

  it('空数组返回空数组', () => {
    expect(traceStagesToThinkingSteps([])).toEqual([])
  })
})
