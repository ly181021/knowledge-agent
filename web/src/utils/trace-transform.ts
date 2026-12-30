/**
 * trace-transform —— TraceStage[] → ThinkingStep[] 转换
 * 供 admin 回溯页复用 StepTimeline 组件渲染
 */
import { THINKING_STEP_ORDER, type ThinkingStep, type PrepareStep } from '@/types/thinking'

/** 后端 TraceStage 的前端投影类型（与 Prisma 返回一致） */
export interface TraceStageLike {
  stage: string
  state: string
  output: unknown
  startedAt: Date | string
  durationMs?: number | null
}

/** 阶段异步落库，同毫秒或乱序写入时按该轮的执行顺序回放。 */
export function traceStagesToThinkingSteps(stages: TraceStageLike[]): ThinkingStep[] {
  const chronologicalSteps = stages
    .filter((s) => s.stage)
    .map((s) => ({
      step: s.stage as PrepareStep,
      ts: new Date(s.startedAt).getTime(),
      payload: (s.output ?? {}) as Record<string, unknown>,
    }))
    .sort((a, b) => a.ts - b.ts)

  // 扩展阶段保留原时间位置，只对实际出现的已知步骤重新排序。
  const knownSteps = chronologicalSteps
    .filter(item => THINKING_STEP_ORDER.includes(item.step))
    .sort((left, right) => THINKING_STEP_ORDER.indexOf(left.step) - THINKING_STEP_ORDER.indexOf(right.step))
  let nextKnownIndex = 0
  return chronologicalSteps.map(item =>
    THINKING_STEP_ORDER.includes(item.step) ? knownSteps[nextKnownIndex++]! : item,
  )
}
